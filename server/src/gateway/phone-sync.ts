// One phone -> web history sync session (Zalo sync-v2) for a 1-1 thread.
// The session sends the request (WS cmd 590), follows the phone through
// `transfer_sync2` control events, downloads and decrypts each batch,
// hands converted messages to the caller and always acks (cmd 591).
// Everything that touches the network is injected so the state machine
// is testable without Zalo.

import {
  buildHistorySyncPayload,
  decodeMessageChunk,
  newSyncId,
  oneOnePartition,
  splitBatchChunks,
  syncMessageToTMessage,
  SyncAckReason,
  SyncBatchType,
  SyncTransferStatus,
  type ConvertedSyncMessage,
  type SyncControlEvent,
  type SyncCrypto,
  type SyncIdMap,
} from "@zalos/zalo-sdk";
import type {
  Message,
  PhoneSyncHooks,
  PhoneSyncRequest,
  PhoneSyncResult,
  PhoneSyncTerminal,
} from "./types.ts";

// Zalo Web waits up to 3 minutes for the phone; between batches a minute
// of silence means the phone went away.
export const PHONE_CONFIRM_TIMEOUT_MS = 180_000;
export const PHONE_IDLE_TIMEOUT_MS = 60_000;
// A batch holds at most `batchSize` (2000) messages; anything near these
// caps is not a real batch.
export const MAX_BATCH_FILE_BYTES = 32 * 1024 * 1024;
export const MAX_CHUNK_RAW_BYTES = 64 * 1024 * 1024;

export type PhoneSyncDeps = {
  crypto: SyncCrypto;
  // Sends cmd 590 with `{data: payload}`; rejects on a Zalo error code.
  sendRequest(payload: Record<string, unknown>): Promise<void>;
  // Sends cmd 591.
  sendAck(syncId: string, reason: number): Promise<void>;
  // Subscribes to parsed `transfer_sync2` controls; returns unsubscribe.
  subscribe(handler: (e: SyncControlEvent) => void): () => void;
  download(url: string, maxBytes: number): Promise<Uint8Array>;
  decompress(data: Uint8Array): Uint8Array;
  ids: SyncIdMap;
  peerGlobalId: string;
  toMessage(m: ConvertedSyncMessage, threadId: string): Message;
  deviceName: string;
  confirmTimeoutMs?: number;
  idleTimeoutMs?: number;
};

type Batch = Extract<SyncControlEvent, { kind: "batch" }>;

export async function runPhoneSync(
  deps: PhoneSyncDeps,
  req: PhoneSyncRequest,
  hooks: PhoneSyncHooks,
  signal: AbortSignal,
): Promise<PhoneSyncResult> {
  const confirmMs = deps.confirmTimeoutMs ?? PHONE_CONFIRM_TIMEOUT_MS;
  const idleMs = deps.idleTimeoutMs ?? PHONE_IDLE_TIMEOUT_MS;
  const ik = deps.crypto.generateKeyPair();
  const ek = deps.crypto.generateKeyPair();
  const syncId = newSyncId();
  const partition = oneOnePartition(deps.peerGlobalId);

  // Events are queued as they arrive and consumed one at a time.
  const queue: SyncControlEvent[] = [];
  let wake: (() => void) | null = null;
  const unsubscribe = deps.subscribe((e) => {
    if (e.syncId !== syncId) return;
    queue.push(e);
    wake?.();
  });
  const onAbort = () => wake?.();
  signal.addEventListener("abort", onAbort);

  let record: Uint8Array | null = null;
  const pending: Batch[] = [];
  const seen = new Set<number>();
  let lastIdx = -1;
  let batches = 0;
  let messages = 0;
  let confirmed = false;
  let requested = false;

  const finish = (status: PhoneSyncTerminal): PhoneSyncResult => {
    hooks.onStatus(status);
    return { status, batches, messages };
  };

  const processBatch = async (b: Batch) => {
    const file = await deps.download(b.msgUrl, MAX_BATCH_FILE_BYTES);
    for (const chunk of splitBatchChunks(file)) {
      if (b.batchType === SyncBatchType.MetadataEmbedded) {
        record = deps.crypto.decryptMetadata(
          chunk,
          ik.publicKey,
          ik.privateKey,
          ek.privateKey,
        ).sessionRecord;
        continue;
      }
      if (record === null) throw new Error("message batch before metadata");
      const raw = deps.decompress(deps.crypto.decryptMessage(chunk, record));
      if (raw.length > MAX_CHUNK_RAW_BYTES) throw new Error("chunk too large");
      const out: Message[] = [];
      for (const part of decodeMessageChunk(raw).partitions) {
        if (part.id !== partition) continue;
        for (const m of part.messages) {
          const t = syncMessageToTMessage(m, deps.ids);
          if (t !== null) out.push(deps.toMessage(t, req.threadId));
        }
      }
      messages += out.length;
      if (out.length > 0) hooks.onMessages(out);
    }
    batches++;
  };

  let ackReason: number = SyncAckReason.Error;
  try {
    try {
      await deps.sendRequest(
        buildHistorySyncPayload({
          syncId,
          ikPublic: ik.publicKey,
          ekPublic: ek.publicKey,
          deviceName: deps.deviceName,
          queries: [{ partition, from: 0, to: req.before, limit: req.limit }],
        }),
      );
      requested = true;
    } catch {
      return finish("failed");
    }
    hooks.onStatus("requested");

    let deadline = Date.now() + confirmMs;
    for (;;) {
      if (signal.aborted) {
        ackReason = SyncAckReason.UserCancel;
        return finish("cancelled");
      }
      const e = queue.shift();
      if (e === undefined) {
        const left = deadline - Date.now();
        if (left <= 0) {
          ackReason = SyncAckReason.UserCancel;
          return finish("timeout");
        }
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, left);
          wake = () => {
            clearTimeout(t);
            resolve();
          };
        });
        wake = null;
        continue;
      }

      if (e.kind === "status") {
        switch (e.status) {
          case SyncTransferStatus.WaitingConfirm:
            if (!confirmed) hooks.onStatus("waiting_confirm");
            break;
          case SyncTransferStatus.Active:
          case SyncTransferStatus.Confirmed:
          case SyncTransferStatus.BypassConfirmed:
            if (!confirmed) hooks.onStatus("receiving");
            confirmed = true;
            deadline = Date.now() + idleMs;
            break;
          case SyncTransferStatus.UserReject:
          case SyncTransferStatus.UserCancel:
            ackReason = SyncAckReason.UserCancel;
            return finish("rejected");
          case SyncTransferStatus.MasterDeviceBusy:
            return finish("busy");
          case SyncTransferStatus.LowStorage:
          case SyncTransferStatus.Logout:
            return finish("failed");
        }
        continue;
      }
      if (e.kind === "error") return finish("failed");
      if (e.kind !== "batch") continue;

      if (!confirmed) hooks.onStatus("receiving");
      confirmed = true;
      deadline = Date.now() + idleMs;
      if (e.err !== 0 || e.msgUrl === "") return finish("failed");
      if (seen.has(e.idx)) continue;
      seen.add(e.idx);
      if (e.isLast) lastIdx = e.idx;
      // Message batches wait for the metadata batch that carries the key.
      if (e.batchType === SyncBatchType.MetadataEmbedded) pending.unshift(e);
      else pending.push(e);
      while (
        pending.length > 0 &&
        (record !== null ||
          pending[0]!.batchType === SyncBatchType.MetadataEmbedded)
      ) {
        try {
          await processBatch(pending.shift()!);
        } catch {
          return finish("failed");
        }
        deadline = Date.now() + idleMs;
      }
      if (lastIdx >= 0 && seen.size >= lastIdx + 1 && pending.length === 0) {
        ackReason = SyncAckReason.SyncSuccess;
        return finish("done");
      }
    }
  } finally {
    unsubscribe();
    signal.removeEventListener("abort", onAbort);
    if (requested) await deps.sendAck(syncId, ackReason).catch(() => {});
  }
}
