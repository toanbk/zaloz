// Phone -> web history sync (Zalo sync-v2).
//
// `runSyncSession` drives one request (WS cmd 590): it follows the phone
// through `transfer_sync2` control events, downloads and decrypts each
// batch, hands the decompressed chunks to the caller and always acks
// (cmd 591). On top of it:
// - `runPhoneSync` syncs older history of one 1-1 thread;
// - `runFullPhoneSync` syncs every conversation of the last 14 days the way
//   Zalo Web's manual sync does: one conversation-list request, then one
//   message request per 30 conversations. The phone asks the user to
//   confirm each request.
// Everything that touches the network is injected so the state machines
// are testable without Zalo.

import {
  buildHistorySyncPayload,
  decodeConversationChunk,
  decodeMessageChunk,
  groupPartition,
  newSyncId,
  oneOnePartition,
  splitBatchChunks,
  syncMessageToTMessage,
  syncWindowStart,
  SyncAckReason,
  SyncBatchType,
  SyncConversationType,
  SyncPriority,
  SyncTransferStatus,
  SYNC_LIMIT_UNLIMITED,
  SYNC_MAX_QUERIES,
  type ConvertedSyncMessage,
  type HistorySyncQuery,
  type SyncControlEvent,
  type SyncConversation,
  type SyncCrypto,
  type SyncDatabase,
  type SyncIdMap,
  type SyncMessage,
} from "@zalos/zalo-sdk";
import type {
  Message,
  PhoneSyncAllHooks,
  PhoneSyncAllResult,
  PhoneSyncHooks,
  PhoneSyncRequest,
  PhoneSyncResult,
  PhoneSyncStatus,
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
// Zalo Web maps global ids to uids 100 at a time.
export const ID_MAP_BATCH = 100;

// The transport one session needs.
export type SyncTransport = {
  crypto: SyncCrypto;
  // Sends cmd 590 with `{data: payload}`; rejects on a Zalo error code.
  sendRequest(payload: Record<string, unknown>): Promise<void>;
  // Sends cmd 591.
  sendAck(syncId: string, reason: number): Promise<void>;
  // Subscribes to parsed `transfer_sync2` controls; returns unsubscribe.
  subscribe(handler: (e: SyncControlEvent) => void): () => void;
  download(url: string, maxBytes: number): Promise<Uint8Array>;
  decompress(data: Uint8Array): Uint8Array;
  deviceName: string;
  confirmTimeoutMs?: number;
  idleTimeoutMs?: number;
};

export type SyncSessionSpec = {
  type: SyncDatabase;
  priority: number;
  queries: HistorySyncQuery[];
  ussidx: number;
};

export type SyncSessionResult = { status: PhoneSyncTerminal; batches: number };

type Batch = Extract<SyncControlEvent, { kind: "batch" }>;
type SessionProgress = Exclude<PhoneSyncStatus, PhoneSyncTerminal>;

// Runs one request. `onChunk` receives every decrypted, decompressed data
// chunk in batch order; a throw from it fails the session.
export async function runSyncSession(
  t: SyncTransport,
  spec: SyncSessionSpec,
  onStatus: (status: SessionProgress) => void,
  onChunk: (raw: Uint8Array) => void | Promise<void>,
  signal: AbortSignal,
): Promise<SyncSessionResult> {
  const confirmMs = t.confirmTimeoutMs ?? PHONE_CONFIRM_TIMEOUT_MS;
  const idleMs = t.idleTimeoutMs ?? PHONE_IDLE_TIMEOUT_MS;
  const ik = t.crypto.generateKeyPair();
  const ek = t.crypto.generateKeyPair();
  const syncId = newSyncId();

  // Events are queued as they arrive and consumed one at a time.
  const queue: SyncControlEvent[] = [];
  let wake: (() => void) | null = null;
  const unsubscribe = t.subscribe((e) => {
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
  let confirmed = false;
  let requested = false;
  const result = (status: PhoneSyncTerminal): SyncSessionResult => ({ status, batches });

  const processBatch = async (b: Batch) => {
    const file = await t.download(b.msgUrl, MAX_BATCH_FILE_BYTES);
    for (const chunk of splitBatchChunks(file)) {
      if (b.batchType === SyncBatchType.MetadataEmbedded) {
        record = t.crypto.decryptMetadata(
          chunk,
          ik.publicKey,
          ik.privateKey,
          ek.privateKey,
        ).sessionRecord;
        continue;
      }
      if (record === null) throw new Error("message batch before metadata");
      const raw = t.decompress(t.crypto.decryptMessage(chunk, record));
      if (raw.length > MAX_CHUNK_RAW_BYTES) throw new Error("chunk too large");
      await onChunk(raw);
    }
    batches++;
  };

  let ackReason: number = SyncAckReason.Error;
  try {
    if (signal.aborted) return result("cancelled");
    try {
      await t.sendRequest(
        buildHistorySyncPayload({
          syncId,
          ikPublic: ik.publicKey,
          ekPublic: ek.publicKey,
          deviceName: t.deviceName,
          type: spec.type,
          priority: spec.priority,
          ussidx: spec.ussidx,
          queries: spec.queries,
        }),
      );
      requested = true;
    } catch {
      return result("failed");
    }
    onStatus("requested");

    let deadline = Date.now() + confirmMs;
    for (;;) {
      if (signal.aborted) {
        ackReason = SyncAckReason.UserCancel;
        return result("cancelled");
      }
      const e = queue.shift();
      if (e === undefined) {
        const left = deadline - Date.now();
        if (left <= 0) {
          ackReason = SyncAckReason.UserCancel;
          return result("timeout");
        }
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, left);
          wake = () => {
            clearTimeout(timer);
            resolve();
          };
        });
        wake = null;
        continue;
      }

      if (e.kind === "status") {
        switch (e.status) {
          case SyncTransferStatus.WaitingConfirm:
            if (!confirmed) onStatus("waiting_confirm");
            break;
          case SyncTransferStatus.Active:
          case SyncTransferStatus.Confirmed:
          case SyncTransferStatus.BypassConfirmed:
            if (!confirmed) onStatus("receiving");
            confirmed = true;
            deadline = Date.now() + idleMs;
            break;
          case SyncTransferStatus.UserReject:
          case SyncTransferStatus.UserCancel:
            ackReason = SyncAckReason.UserCancel;
            return result("rejected");
          case SyncTransferStatus.MasterDeviceBusy:
            return result("busy");
          case SyncTransferStatus.LowStorage:
          case SyncTransferStatus.Logout:
            return result("failed");
        }
        continue;
      }
      if (e.kind === "error") return result("failed");
      if (e.kind !== "batch") continue;

      if (!confirmed) onStatus("receiving");
      confirmed = true;
      deadline = Date.now() + idleMs;
      if (e.err !== 0 || e.msgUrl === "") return result("failed");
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
          return result("failed");
        }
        deadline = Date.now() + idleMs;
      }
      if (lastIdx >= 0 && seen.size >= lastIdx + 1 && pending.length === 0) {
        ackReason = SyncAckReason.SyncSuccess;
        return result("done");
      }
    }
  } finally {
    unsubscribe();
    signal.removeEventListener("abort", onAbort);
    if (requested) await t.sendAck(syncId, ackReason).catch(() => {});
  }
}

export type ToMessage = (
  m: ConvertedSyncMessage,
  threadId: string,
  isGroup: boolean,
) => Message;

// ---- one 1-1 thread ----

export type PhoneSyncDeps = SyncTransport & {
  ids: SyncIdMap;
  peerGlobalId: string;
  toMessage: ToMessage;
};

export async function runPhoneSync(
  deps: PhoneSyncDeps,
  req: PhoneSyncRequest,
  hooks: PhoneSyncHooks,
  signal: AbortSignal,
): Promise<PhoneSyncResult> {
  const partition = oneOnePartition(deps.peerGlobalId);
  let messages = 0;
  const r = await runSyncSession(
    deps,
    {
      type: "message",
      priority: SyncPriority.Normal,
      ussidx: 0,
      queries: [{ partition, from: 0, to: req.before, limit: req.limit }],
    },
    hooks.onStatus,
    (raw) => {
      const out: Message[] = [];
      for (const part of decodeMessageChunk(raw).partitions) {
        if (part.id !== partition) continue;
        for (const m of part.messages) {
          const t = syncMessageToTMessage(m, deps.ids);
          if (t !== null) out.push(deps.toMessage(t, req.threadId, false));
        }
      }
      messages += out.length;
      if (out.length > 0) hooks.onMessages(out);
    },
    signal,
  );
  hooks.onStatus(r.status);
  return { status: r.status, batches: r.batches, messages };
}

// ---- every conversation of the sync window ----

export type FullPhoneSyncDeps = SyncTransport & {
  selfUid: string;
  selfGlobalId: string;
  // Global ids -> uids (`gid/decrypt`); unknown ids are left out.
  mapUsers(globalIds: string[]): Promise<Map<string, string>>;
  // Group global id -> group id, from group info.
  groupIds(): Promise<Map<string, string>>;
  toMessage: ToMessage;
  now?: () => Date;
};

type Target = { partition: string; threadId: string; isGroup: boolean };

// Global ids a message refers to: sender, quote owner, mentions.
function referencedIds(m: SyncMessage): string[] {
  const out = [m.senderId];
  if (m.meta?.quote !== undefined) out.push(m.meta.quote.ownerId);
  for (const x of m.meta?.mentions ?? []) out.push(x.uid);
  return out;
}

export async function runFullPhoneSync(
  deps: FullPhoneSyncDeps,
  hooks: PhoneSyncAllHooks,
  signal: AbortSignal,
): Promise<PhoneSyncAllResult> {
  const from = syncWindowStart(deps.now?.() ?? new Date());
  const window = { from, to: Number.MAX_SAFE_INTEGER, limit: SYNC_LIMIT_UNLIMITED };
  let step = 1;
  let steps = 1;
  let conversations = 0;
  let messages = 0;
  const progress = (status: PhoneSyncStatus) =>
    hooks.onProgress({ status, step, steps, conversations });
  const finish = (status: PhoneSyncTerminal): PhoneSyncAllResult => {
    progress(status);
    return { status, conversations, messages };
  };

  // 1. Conversation list.
  const convs: SyncConversation[] = [];
  const list = await runSyncSession(
    deps,
    {
      type: "conversation",
      priority: SyncPriority.Normal,
      ussidx: 0,
      queries: [{ partition: "", ...window }],
    },
    progress,
    (raw) => void convs.push(...decodeConversationChunk(raw).conversations),
    signal,
  );
  if (list.status !== "done") return finish(list.status);

  // 2. Global ids -> thread ids.
  const uids = new Map<string, string>([[deps.selfGlobalId, deps.selfUid]]);
  const mapMissing = async (ids: Iterable<string>) => {
    const missing = [...new Set(ids)].filter(
      (g) => g !== "" && g !== "-1" && !uids.has(g),
    );
    for (let i = 0; i < missing.length; i += ID_MAP_BATCH) {
      if (signal.aborted) return;
      const got = await deps.mapUsers(missing.slice(i, i + ID_MAP_BATCH));
      for (const [g, uid] of got) uids.set(g, uid);
    }
  };
  const ones = convs.filter((c) => c.convType === SyncConversationType.OneOne);
  const groups = convs.filter((c) => c.convType === SyncConversationType.Group);
  let groupMap = new Map<string, string>();
  try {
    await mapMissing(ones.map((c) => c.convId));
    if (groups.length > 0) groupMap = await deps.groupIds();
  } catch {
    return finish("failed");
  }
  if (signal.aborted) return finish("cancelled");
  const targets: Target[] = [];
  for (const c of ones) {
    const uid = uids.get(c.convId);
    if (uid !== undefined && uid !== deps.selfUid) {
      targets.push({ partition: oneOnePartition(c.convId), threadId: uid, isGroup: false });
    }
  }
  for (const c of groups) {
    const gid = groupMap.get(c.convId);
    if (gid !== undefined) {
      targets.push({ partition: groupPartition(c.convId), threadId: gid, isGroup: true });
    }
  }
  conversations = targets.length;
  if (targets.length === 0) return finish("done");

  // 3. Messages, 30 conversations per request.
  steps = 1 + Math.ceil(targets.length / SYNC_MAX_QUERIES);
  for (let i = 0; i < targets.length; i += SYNC_MAX_QUERIES) {
    step++;
    const chunk = targets.slice(i, i + SYNC_MAX_QUERIES);
    const byPartition = new Map(chunk.map((t) => [t.partition, t]));
    const r = await runSyncSession(
      deps,
      {
        type: "message",
        priority: SyncPriority.Low,
        ussidx: step - 1,
        queries: chunk.map((t) => ({ partition: t.partition, ...window })),
      },
      progress,
      async (raw) => {
        for (const part of decodeMessageChunk(raw).partitions) {
          const target = byPartition.get(part.id);
          if (target === undefined) continue;
          // Senders that left or are not contacts still map through
          // gid/decrypt; a failed lookup only drops those messages.
          await mapMissing(part.messages.flatMap(referencedIds)).catch(() => {});
          const ids: SyncIdMap = {
            selfUid: deps.selfUid,
            threadId: target.threadId,
            isGroup: target.isGroup,
            uidOf: (g) => uids.get(g),
          };
          const out: Message[] = [];
          for (const m of part.messages) {
            // Not yet stored on Zalo's server: no id to dedupe on.
            if (!(BigInt(m.globalId) > 0n)) continue;
            const t = syncMessageToTMessage(m, ids);
            if (t !== null) out.push(deps.toMessage(t, target.threadId, target.isGroup));
          }
          messages += out.length;
          if (out.length > 0) hooks.onMessages(out);
        }
      },
      signal,
    );
    if (r.status !== "done") return finish(r.status);
  }
  return finish("done");
}
