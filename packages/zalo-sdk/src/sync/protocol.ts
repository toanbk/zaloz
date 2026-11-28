// Phone -> web history sync ("sync-v2"), as used by Zalo Web's
// "đồng bộ tin nhắn": the web session asks the phone (WS cmd 590), the
// phone reports progress and uploads encrypted batches through
// `transfer_sync2` control events, and the web acks with cmd 591.

export const SYNC_CMD = {
  REQUEST: 590,
  ACK_DELETE: 591,
  WAKE_MOBILE: 592,
} as const;

export const SyncTransferStatus = {
  Active: 1,
  Idle: 2,
  WaitingConfirm: 3,
  Confirmed: 4,
  BypassConfirmed: 5,
  UserReject: 6,
  UserCancel: 7,
  MasterDeviceBusy: 8,
  LowStorage: 9,
  Logout: 10,
} as const;

export const SyncBatchType = { Message: 1, MetadataEmbedded: 2 } as const;

export const SyncAckReason = {
  UserCancel: 0,
  SyncSuccess: 1,
  Error: 2,
  OutDated: 3,
} as const;

export const SyncDevice = { Mobile: 0, Web: 1, PC: 2 } as const;

export const SYNC_TYPE_FULL = 0;
// Batch size the web client asks for (messages per uploaded batch).
export const SYNC_DEFAULT_BATCH_SIZE = 2000;

// Request priority (Zalo Web's TaskPriority): the conversation list uses
// Normal, the remaining messages of a full sync use Low.
export const SyncPriority = { High: 0, Normal: 1, Low: 2 } as const;
// What Zalo Web sends for "no limit".
export const SYNC_LIMIT_UNLIMITED = 2147483647;
// Zalo Web splits message queries into requests of at most this many.
export const SYNC_MAX_QUERIES = 30;
// Default manual sync window (days back from today's midnight).
export const SYNC_WINDOW_DAYS = 14;

export type SyncDatabase = "message" | "conversation";

// 00:00 local time of the day `days` before `now`, as Zalo Web computes the
// start of a manual sync window.
export function syncWindowStart(now: Date = new Date(), days = SYNC_WINDOW_DAYS): number {
  const d = new Date(now.getTime());
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - days);
  return d.getTime();
}

export interface HistorySyncQuery {
  // `oneone/<globalId>` or `group/<globalId>`.
  partition: string;
  // Millisecond window; the phone returns the newest `limit` inside it.
  from: number;
  to: number;
  limit: number;
}

export interface HistorySyncRequest {
  syncId: string;
  ikPublic: Uint8Array;
  ekPublic: Uint8Array;
  deviceName: string;
  queries: HistorySyncQuery[];
  // Database the queries read; defaults to "message".
  type?: SyncDatabase;
  // Index of this request within the user's sync session.
  ussidx?: number;
  priority?: number;
  batchSize?: number;
}

const b64 = (b: Uint8Array): string => Buffer.from(b).toString("base64");

// The cmd 590 payload (sent wrapped as `{data: payload}`).
export function buildHistorySyncPayload(r: HistorySyncRequest): Record<string, unknown> {
  return {
    syncId: r.syncId,
    syncType: SYNC_TYPE_FULL,
    ek: b64(r.ekPublic),
    ik: b64(r.ikPublic),
    toDevice: SyncDevice.Mobile,
    tempKey: "",
    deviceName: r.deviceName,
    req: {
      type: r.type ?? "message",
      priority: r.priority ?? SyncPriority.Normal,
      batchSize: r.batchSize ?? SYNC_DEFAULT_BATCH_SIZE,
      queries: r.queries.map((q) => ({
        partition: q.partition,
        from: q.from,
        to: q.to,
        limit: q.limit,
      })),
    },
    ver: 1,
    ussidx: r.ussidx ?? 0,
  };
}

export function oneOnePartition(globalId: string): string {
  return `oneone/${globalId}`;
}

export function groupPartition(globalId: string): string {
  return `group/${globalId}`;
}

// 32 url-safe random characters, the shape the web client uses.
export function newSyncId(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return Buffer.from(bytes).toString("base64url").slice(0, 32);
}

export type SyncControlEvent =
  | { kind: "status"; syncId: string; status: number; fromDevice: number }
  | {
      kind: "batch";
      syncId: string;
      idx: number;
      isLast: boolean;
      err: number;
      msgUrl: string;
      batchType: number;
    }
  | { kind: "error"; syncId: string; err: number }
  | { kind: "other"; syncId: string; act: string };

const numOf = (v: unknown, dflt = 0): number => {
  const n = typeof v === "string" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : dflt;
};

// Reads a WS control item; returns null unless it is a `transfer_sync2`
// event.
export function parseSyncControl(item: unknown): SyncControlEvent | null {
  const content = (item as { content?: unknown } | null)?.content as
    | { act_type?: unknown; act?: unknown; data?: unknown }
    | undefined;
  if (content?.act_type !== "transfer_sync2") return null;
  let data = content.data;
  if (typeof data === "string") {
    try {
      data = JSON.parse(data);
    } catch {
      data = {};
    }
  }
  const d = (data ?? {}) as Record<string, unknown>;
  const syncId = typeof d.syncId === "string" ? d.syncId : "";
  const errOf = () => numOf(d.err ?? d.errorCode ?? d.error_code, 0);
  switch (content.act) {
    case "transfer_status":
      return {
        kind: "status",
        syncId,
        status: numOf(d.status, -1),
        fromDevice: numOf(d.fromDevice, -1),
      };
    case "upload_batch":
      return {
        kind: "batch",
        syncId,
        idx: numOf(d.idx, -1),
        isLast: d.isLast === true || d.isLast === 1 || d.isLast === "true",
        err: errOf(),
        msgUrl: typeof d.msgUrl === "string" ? d.msgUrl : "",
        batchType: numOf(d.batchType, 0),
      };
    case "transfer_error":
      return { kind: "error", syncId, err: errOf() };
    default:
      return { kind: "other", syncId, act: String(content.act ?? "") };
  }
}
