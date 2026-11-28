import { describe, expect, test } from "bun:test";
import type { SyncControlEvent, SyncCrypto } from "@zalos/zalo-sdk";
import {
  runFullPhoneSync,
  runPhoneSync,
  type FullPhoneSyncDeps,
  type PhoneSyncDeps,
} from "../src/gateway/phone-sync.ts";
import {
  DEFAULT_SYNC_WASM_SHA256,
  DEFAULT_SYNC_WASM_URL,
  loadVerifiedSyncCrypto,
  syncWasmSource,
} from "../src/gateway/sync-wasm.ts";
import { normalizeZcaMessage, syncDeviceName } from "../src/gateway/zca.ts";
import type { Message, PhoneSyncAllProgress, PhoneSyncStatus } from "../src/gateway/types.ts";

// ---- fixtures: protobuf chunk and batch file ----
const enc = new TextEncoder();
function varint(n: bigint): number[] {
  const out: number[] = [];
  let v = BigInt.asUintN(64, n);
  do {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) b |= 0x80;
    out.push(b);
  } while (v > 0n);
  return out;
}
function pb(...fs: [number, number | bigint | string | Uint8Array][]): Uint8Array {
  const out: number[] = [];
  for (const [no, v] of fs) {
    if (typeof v === "number" || typeof v === "bigint") {
      out.push(...varint(BigInt(no << 3)), ...varint(BigInt(v)));
    } else {
      const b = typeof v === "string" ? enc.encode(v) : v;
      out.push(...varint(BigInt((no << 3) | 2)), ...varint(BigInt(b.length)), ...b);
    }
  }
  return new Uint8Array(out);
}
const textMsg = (sender: string, id: number, text: string) =>
  pb([1, sender], [2, id], [4, 0], [5, 1_700_000_000_000 + id], [6, id * 10], [7, text]);
const chunkOf = (partition: string, ...msgs: Uint8Array[]) =>
  pb([1, 1], [2, pb([1, partition], ...msgs.map((m) => [2, m] as [number, Uint8Array]))]);
function batchFile(...chunks: Uint8Array[]): Uint8Array {
  const parts: number[] = [];
  for (const c of chunks) {
    const len = new Uint8Array(4);
    new DataView(len.buffer).setUint32(0, c.length, true);
    parts.push(...len, ...c);
  }
  return new Uint8Array(parts);
}

// Identity "cipher": metadata chunk bytes become the session record and
// message chunks pass through unchanged.
const fakeCrypto: SyncCrypto = {
  generateKeyPair: () => ({ publicKey: new Uint8Array(33), privateKey: new Uint8Array(32) }),
  decryptMetadata: (ct) => ({ plaintext: ct, sessionRecord: ct }),
  decryptMessage: (ct, record) => {
    if (record.length === 0) throw new Error("bad record");
    return ct;
  },
  createMetadataCipher: () => {
    throw new Error("unused");
  },
  encryptMessage: () => {
    throw new Error("unused");
  },
};

type Harness = {
  deps: PhoneSyncDeps;
  sent: Record<string, unknown>[];
  acks: number[];
  push(e: Omit<Extract<SyncControlEvent, { kind: "status" }>, "syncId"> | Omit<Extract<SyncControlEvent, { kind: "batch" }>, "syncId"> | { kind: "error"; err: number }): void;
  files: Map<string, Uint8Array>;
};

function harness(over: Partial<PhoneSyncDeps> = {}): Harness {
  const sent: Record<string, unknown>[] = [];
  const acks: number[] = [];
  const files = new Map<string, Uint8Array>();
  let handler: ((e: SyncControlEvent) => void) | null = null;
  let syncId = "";
  const deps: PhoneSyncDeps = {
    crypto: fakeCrypto,
    sendRequest: async (p) => {
      sent.push(p);
      syncId = String(p.syncId);
    },
    sendAck: async (id, reason) => {
      expect(id).toBe(syncId);
      acks.push(reason);
    },
    subscribe: (h) => {
      handler = h;
      return () => {
        handler = null;
      };
    },
    download: async (url) => {
      const f = files.get(url);
      if (f === undefined) throw new Error("404");
      return f;
    },
    decompress: (d) => d,
    ids: {
      selfUid: "me",
      threadId: "peer",
      uidOf: (g) => ({ gMe: "me", gPeer: "peer" })[g],
    },
    peerGlobalId: "gPeer",
    toMessage: (m, threadId, isGroup) =>
      normalizeZcaMessage({ type: isGroup ? 1 : 0, threadId, isSelf: m.isSelf, data: m.data } as never),
    deviceName: "Chrome - macOS",
    confirmTimeoutMs: 1000,
    idleTimeoutMs: 1000,
    ...over,
  };
  return {
    deps,
    sent,
    acks,
    files,
    push: (e) => {
      // Foreign sessions are ignored by the runner.
      handler?.({ ...e, syncId: "someone-else" } as SyncControlEvent);
      handler?.({ ...e, syncId } as SyncControlEvent);
    },
  };
}

function collect() {
  const statuses: PhoneSyncStatus[] = [];
  const messages: Message[] = [];
  return {
    statuses,
    messages,
    hooks: {
      onStatus: (s: PhoneSyncStatus) => statuses.push(s),
      onMessages: (m: Message[]) => messages.push(...m),
    },
  };
}

const tick = () => new Promise((r) => setTimeout(r, 5));
const req = { threadId: "peer", before: 1_800_000_000_000, limit: 500 };

describe("runPhoneSync", () => {
  test("happy path: confirm, metadata, messages, ack success", async () => {
    const h = harness();
    h.files.set("https://s.zdn.vn/meta", batchFile(new Uint8Array([1, 2, 3])));
    h.files.set(
      "https://s.zdn.vn/m1",
      batchFile(
        chunkOf("oneone/gPeer", textMsg("gPeer", 1, "hi"), textMsg("gMe", 2, "yo"), textMsg("gX", 3, "?")),
        chunkOf("oneone/gOther", textMsg("gPeer", 4, "elsewhere")),
      ),
    );
    const c = collect();
    const run = runPhoneSync(h.deps, req, c.hooks, new AbortController().signal);
    await tick();
    expect(h.sent[0]).toMatchObject({
      syncType: 0,
      toDevice: 0,
      deviceName: "Chrome - macOS",
      req: { type: "message", queries: [{ partition: "oneone/gPeer", from: 0, to: req.before, limit: 500 }] },
    });
    h.push({ kind: "status", status: 3, fromDevice: 0 });
    h.push({ kind: "status", status: 4, fromDevice: 0 });
    // The message batch arrives before the metadata one; it must wait.
    h.push({ kind: "batch", idx: 1, isLast: true, err: 0, msgUrl: "https://s.zdn.vn/m1", batchType: 1 });
    h.push({ kind: "batch", idx: 0, isLast: false, err: 0, msgUrl: "https://s.zdn.vn/meta", batchType: 2 });
    const res = await run;
    expect(res).toEqual({ status: "done", batches: 2, messages: 2 });
    expect(c.statuses).toEqual(["requested", "waiting_confirm", "receiving", "done"]);
    expect(c.messages.map((m) => [m.id, m.senderId, m.isSelf, m.text, m.threadId])).toEqual([
      ["10", "peer", false, "hi", "peer"],
      ["20", "me", true, "yo", "peer"],
    ]);
    expect(h.acks).toEqual([1]);
  });

  test("phone rejects", async () => {
    const h = harness();
    const c = collect();
    const run = runPhoneSync(h.deps, req, c.hooks, new AbortController().signal);
    await tick();
    h.push({ kind: "status", status: 6, fromDevice: 0 });
    expect((await run).status).toBe("rejected");
    expect(h.acks).toEqual([0]);
  });

  test("no confirmation times out", async () => {
    const h = harness({ confirmTimeoutMs: 30 });
    const c = collect();
    const res = await runPhoneSync(h.deps, req, c.hooks, new AbortController().signal);
    expect(res.status).toBe("timeout");
    expect(c.statuses).toEqual(["requested", "timeout"]);
    expect(h.acks).toEqual([0]);
  });

  test("abort cancels", async () => {
    const h = harness();
    const c = collect();
    const ctl = new AbortController();
    const run = runPhoneSync(h.deps, req, c.hooks, ctl.signal);
    await tick();
    ctl.abort();
    expect((await run).status).toBe("cancelled");
    expect(h.acks).toEqual([0]);
  });

  test("batch error and failed download fail the session", async () => {
    for (const ev of [
      { kind: "batch", idx: 0, isLast: true, err: 5, msgUrl: "x", batchType: 2 },
      { kind: "batch", idx: 0, isLast: true, err: 0, msgUrl: "https://s.zdn.vn/missing", batchType: 2 },
      { kind: "error", err: 1107 },
    ] as const) {
      const h = harness();
      const c = collect();
      const run = runPhoneSync(h.deps, req, c.hooks, new AbortController().signal);
      await tick();
      h.push(ev);
      expect((await run).status).toBe("failed");
      expect(h.acks).toEqual([2]);
    }
  });

  test("refused request ends without an ack", async () => {
    const h = harness({
      sendRequest: async () => {
        throw new Error("refused");
      },
    });
    const c = collect();
    expect((await runPhoneSync(h.deps, req, c.hooks, new AbortController().signal)).status).toBe(
      "failed",
    );
    expect(h.acks).toEqual([]);
  });
});

describe("runFullPhoneSync", () => {
  const conv = (id: string, type: number) => pb([1, id], [2, type], [4, 1_700_000_000_000]);
  const convChunk = (...cs: Uint8Array[]) =>
    pb([1, 1], ...cs.map((c) => [2, c] as [number, Uint8Array]));
  const now = () => new Date(2026, 10, 28, 15, 30);
  const windowStart = new Date(2026, 10, 14).getTime();

  function fullHarness(over: Partial<FullPhoneSyncDeps> = {}) {
    const h = harness();
    const mapCalls: string[][] = [];
    const deps: FullPhoneSyncDeps = {
      ...h.deps,
      selfUid: "me",
      selfGlobalId: "gMe",
      mapUsers: async (ids) => {
        mapCalls.push(ids);
        return new Map(ids.filter((g) => g !== "gGhost").map((g) => [g, `u${g.slice(1)}`]));
      },
      groupIds: async () => new Map([["gG", "grp"]]),
      now,
      ...over,
    };
    // Waits for request `n` (1-based), then confirms and serves its batches.
    const serve = async (n: number, ...chunks: Uint8Array[]) => {
      while (h.sent.length < n) await tick();
      h.files.set(`https://s.zdn.vn/meta${n}`, batchFile(new Uint8Array([n])));
      h.files.set(`https://s.zdn.vn/data${n}`, batchFile(...chunks));
      h.push({ kind: "status", status: 3, fromDevice: 0 });
      h.push({ kind: "status", status: 4, fromDevice: 0 });
      h.push({ kind: "batch", idx: 0, isLast: false, err: 0, msgUrl: `https://s.zdn.vn/meta${n}`, batchType: 2 });
      h.push({ kind: "batch", idx: 1, isLast: true, err: 0, msgUrl: `https://s.zdn.vn/data${n}`, batchType: 1 });
    };
    const progress: PhoneSyncAllProgress[] = [];
    const messages: Message[] = [];
    const hooks = {
      onProgress: (p: PhoneSyncAllProgress) => progress.push(p),
      onMessages: (m: Message[]) => messages.push(...m),
    };
    return { h, deps, serve, mapCalls, progress, messages, hooks };
  }

  test("lists conversations, then requests their messages 30 at a time", async () => {
    const f = fullHarness();
    const ones = Array.from({ length: 32 }, (_, i) => conv(`g${i}`, 1));
    const run = runFullPhoneSync(f.deps, f.hooks, new AbortController().signal);
    await f.serve(
      1,
      convChunk(...ones, conv("gMe", 1), conv("gGhost", 1), conv("gG", 2), conv("gUnknownGroup", 2)),
    );
    await f.serve(
      2,
      chunkOf(
        "oneone/g0",
        textMsg("g0", 1, "hi"),
        textMsg("gMe", 2, "yo"),
        textMsg("gStranger", 3, "late sender"),
        textMsg("g0", 0, "not stored yet"),
      ),
      chunkOf("oneone/gNotAsked", textMsg("g1", 4, "elsewhere")),
    );
    await f.serve(3, chunkOf("group/gG", textMsg("g1", 5, "group hi")));
    const res = await run;

    expect(res).toEqual({ status: "done", conversations: 33, messages: 4 });
    const window = { from: windowStart, to: Number.MAX_SAFE_INTEGER, limit: 2147483647 };
    expect(f.h.sent.map((p) => [(p.req as { type: string }).type, (p.req as { priority: number }).priority, p.ussidx])).toEqual([
      ["conversation", 1, 0],
      ["message", 2, 1],
      ["message", 2, 2],
    ]);
    expect((f.h.sent[0]!.req as { queries: unknown[] }).queries).toEqual([{ partition: "", ...window }]);
    const q1 = (f.h.sent[1]!.req as { queries: { partition: string }[] }).queries;
    const q2 = (f.h.sent[2]!.req as { queries: { partition: string }[] }).queries;
    expect(q1.length).toBe(30);
    expect(q1[0]).toEqual({ partition: "oneone/g0", ...window });
    expect(q2.map((q) => q.partition)).toEqual(["oneone/g30", "oneone/g31", "group/gG"]);
    // Self and unmappable conversations are not requested.
    expect([...q1, ...q2].some((q) => q.partition.includes("gMe") || q.partition.includes("gGhost"))).toBe(false);
    // Conversation ids map in one batch; a new sender maps when first seen.
    expect(f.mapCalls).toEqual([[...ones.map((_, i) => `g${i}`), "gGhost"], ["gStranger"]]);

    expect(f.messages.map((m) => [m.threadId, m.threadType, m.senderId, m.isSelf, m.text])).toEqual([
      ["u0", "user", "u0", false, "hi"],
      ["u0", "user", "me", true, "yo"],
      ["u0", "user", "uStranger", false, "late sender"],
      ["grp", "group", "u1", false, "group hi"],
    ]);
    expect(f.progress.at(-1)).toEqual({ status: "done", step: 3, steps: 3, conversations: 33 });
    expect(f.progress.filter((p) => p.status === "waiting_confirm").map((p) => [p.step, p.steps])).toEqual([
      [1, 1],
      [2, 3],
      [3, 3],
    ]);
    expect(f.h.acks).toEqual([1, 1, 1]);
  });

  test("a rejected message request ends the run", async () => {
    const f = fullHarness();
    const run = runFullPhoneSync(f.deps, f.hooks, new AbortController().signal);
    await f.serve(1, convChunk(conv("g1", 1)));
    while (f.h.sent.length < 2) await tick();
    f.h.push({ kind: "status", status: 6, fromDevice: 0 });
    expect(await run).toEqual({ status: "rejected", conversations: 1, messages: 0 });
    expect(f.progress.at(-1)).toEqual({ status: "rejected", step: 2, steps: 2, conversations: 1 });
    expect(f.h.acks).toEqual([1, 0]);
  });

  test("cancel, failed id mapping, and nothing to sync", async () => {
    const a = fullHarness();
    const ctl = new AbortController();
    const run = runFullPhoneSync(a.deps, a.hooks, ctl.signal);
    await tick();
    ctl.abort();
    expect((await run).status).toBe("cancelled");
    expect(a.h.sent.length).toBe(1);

    const b = fullHarness({
      mapUsers: async () => {
        throw new Error("down");
      },
    });
    const runB = runFullPhoneSync(b.deps, b.hooks, new AbortController().signal);
    await b.serve(1, convChunk(conv("g1", 1)));
    expect((await runB).status).toBe("failed");
    expect(b.h.sent.length).toBe(1);

    const c = fullHarness();
    const runC = runFullPhoneSync(c.deps, c.hooks, new AbortController().signal);
    await c.serve(1, convChunk(conv("gMe", 1)));
    expect(await runC).toEqual({ status: "done", conversations: 0, messages: 0 });
    expect(c.h.sent.length).toBe(1);
  });
});

describe("sync module source", () => {
  test("pin and env override", () => {
    expect(syncWasmSource({})).toEqual({ url: DEFAULT_SYNC_WASM_URL, sha256: DEFAULT_SYNC_WASM_SHA256 });
    const sha = "a".repeat(64);
    expect(syncWasmSource({ ZALOS_SYNC_WASM_URL: "https://x.zalo.me/a.wasm", ZALOS_SYNC_WASM_SHA256: sha })).toEqual({
      url: "https://x.zalo.me/a.wasm",
      sha256: sha,
    });
    expect(() => syncWasmSource({ ZALOS_SYNC_WASM_URL: "https://x" })).toThrow();
    expect(() => syncWasmSource({ ZALOS_SYNC_WASM_SHA256: sha })).toThrow();
  });

  test("hash mismatch is rejected before instantiation", async () => {
    await expect(
      loadVerifiedSyncCrypto({ url: "u", sha256: "0".repeat(64) }, async () => new Uint8Array([0, 97, 115, 109])),
    ).rejects.toThrow("hash mismatch");
  });

  test("device label", () => {
    expect(
      syncDeviceName("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/126 Safari/537.36"),
    ).toBe("Chrome - macOS");
    expect(syncDeviceName("Mozilla/5.0 (Windows NT 10.0) Gecko/20100101 Firefox/128.0")).toBe("Firefox - Windows");
  });
});

describe("sync.phoneHistory RPC", () => {
  const helpers = import("./support/helpers.ts");
  const peerMsg = (id: string, ts: number): Message => ({
    id,
    cliId: `c${id}`,
    threadId: "friend-1",
    threadType: "user",
    senderId: "friend-1",
    senderName: "",
    ts,
    isSelf: false,
    kind: "text",
    text: `old ${id}`,
    reactions: {},
    recalled: false,
  });

  test("ingests batches as read history and reports progress", async () => {
    const h = await helpers;
    const env = await h.makeEnv();
    try {
      const admin = await h.pairDevice(env, { name: "admin" });
      const control = await h.controlClient(env, admin);
      const slot = await h.loginQrAccount(env, control);
      control.close();
      const gw = env.factory.gateways.at(-1)!;
      gw.phoneSyncSteps = [
        "requested",
        "waiting_confirm",
        "receiving",
        [peerMsg("p1", 1_600_000_000_000), peerMsg("p2", 1_600_000_001_000)],
        [peerMsg("p2", 1_600_000_001_000), { ...peerMsg("x", 1), threadId: "other" }],
      ];
      const c = await h.accountClient(env, admin, slot);
      const doneEvt = c.waitEvent(
        "history.phoneSync",
        5000,
        (e) => (e.data as { status: string }).status === "done",
      );
      expect(await c.request("sync.phoneHistory", { threadId: "friend-1" })).toEqual({ started: true });
      const evt = await doneEvt;
      expect(evt.data).toEqual({ threadId: "friend-1", status: "done", received: 3, added: 2 });
      expect(evt.seq).toBeUndefined();
      const statuses = c.events
        .filter((e) => e.event === "history.phoneSync")
        .map((e) => (e.data as { status: string }).status);
      expect(statuses).toEqual(["requested", "waiting_confirm", "receiving", "done"]);
      await env.server.accounts.phoneSyncSettled(slot);
      expect(env.server.store.countMessages(slot, "friend-1", "user")).toBe(2);
      expect(env.server.store.getThread(slot, "friend-1", "user")?.unread ?? 0).toBe(0);
      const call = gw.calls.find((x) => x.method === "syncPhoneHistory")!;
      expect((call.args[0] as { limit: number }).limit).toBe(500);

      // The next sync asks for messages older than the oldest stored one.
      gw.phoneSyncSteps = [];
      await c.request("sync.phoneHistory", { threadId: "friend-1" });
      await env.server.accounts.phoneSyncSettled(slot);
      const second = gw.calls.filter((x) => x.method === "syncPhoneHistory")[1]!;
      expect((second.args[0] as { before: number }).before).toBe(1_600_000_000_000);
      c.close();
    } finally {
      await env.cleanup();
    }
  });

  test("one sync per account, cancel, and bad params", async () => {
    const h = await helpers;
    const env = await h.makeEnv();
    try {
      const admin = await h.pairDevice(env, { name: "admin" });
      const control = await h.controlClient(env, admin);
      const slot = await h.loginQrAccount(env, control);
      control.close();
      const gw = env.factory.gateways.at(-1)!;
      gw.phoneSyncGate = new Promise(() => {});
      const c = await h.accountClient(env, admin, slot);
      await c.request("sync.phoneHistory", { threadId: "friend-1" });
      await expect(c.request("sync.phoneHistory", { threadId: "friend-2" })).rejects.toThrow();
      await expect(c.request("sync.phoneHistory", {})).rejects.toThrow();
      const cancelled = c.waitEvent(
        "history.phoneSync",
        5000,
        (e) => (e.data as { status: string }).status === "cancelled",
      );
      expect(await c.request("sync.phoneHistoryCancel", {})).toEqual({ cancelled: true });
      await cancelled;
      await env.server.accounts.phoneSyncSettled(slot);
      expect(await c.request("sync.phoneHistoryCancel", {})).toEqual({ cancelled: false });
      c.close();
    } finally {
      await env.cleanup();
    }
  });

  test("sync.phoneAll ingests every thread and reports steps", async () => {
    const h = await helpers;
    const env = await h.makeEnv();
    try {
      const admin = await h.pairDevice(env, { name: "admin" });
      const control = await h.controlClient(env, admin);
      const slot = await h.loginQrAccount(env, control);
      control.close();
      const gw = env.factory.gateways.at(-1)!;
      const groupMsg: Message = {
        ...peerMsg("g1", 1_600_000_002_000),
        threadId: "group-1",
        threadType: "group",
      };
      gw.phoneSyncAllSteps = [
        { status: "requested", step: 1, steps: 1, conversations: 0 },
        { status: "waiting_confirm", step: 1, steps: 1, conversations: 0 },
        { status: "requested", step: 2, steps: 2, conversations: 2 },
        { status: "waiting_confirm", step: 2, steps: 2, conversations: 2 },
        { status: "receiving", step: 2, steps: 2, conversations: 2 },
        [peerMsg("p1", 1_600_000_000_000), groupMsg],
        [peerMsg("p1", 1_600_000_000_000)],
      ];
      const c = await h.accountClient(env, admin, slot);
      const doneEvt = c.waitEvent(
        "history.phoneSyncAll",
        5000,
        (e) => (e.data as { status: string }).status === "done",
      );
      expect(await c.request("sync.phoneAll", {})).toEqual({ started: true });
      expect((await doneEvt).data).toEqual({
        status: "done",
        step: 2,
        steps: 2,
        conversations: 2,
        received: 3,
        added: 2,
        threads: 2,
      });
      const steps = c.events
        .filter((e) => e.event === "history.phoneSyncAll")
        .map((e) => e.data as { status: string; step: number });
      expect(steps.filter((s) => s.status === "waiting_confirm").map((s) => s.step)).toEqual([1, 2]);
      await env.server.accounts.phoneSyncSettled(slot);
      expect(env.server.store.countMessages(slot, "friend-1", "user")).toBe(1);
      expect(env.server.store.countMessages(slot, "group-1", "group")).toBe(1);
      expect(env.server.store.getThread(slot, "group-1", "group")?.unread ?? 0).toBe(0);
      c.close();
    } finally {
      await env.cleanup();
    }
  });

  test("sync.phoneAll shares the lock and cancel with the 1-1 sync", async () => {
    const h = await helpers;
    const env = await h.makeEnv();
    try {
      const admin = await h.pairDevice(env, { name: "admin" });
      const control = await h.controlClient(env, admin);
      const slot = await h.loginQrAccount(env, control);
      control.close();
      const gw = env.factory.gateways.at(-1)!;
      gw.phoneSyncGate = new Promise(() => {});
      const c = await h.accountClient(env, admin, slot);
      await c.request("sync.phoneHistory", { threadId: "friend-1" });
      await expect(c.request("sync.phoneAll", {})).rejects.toThrow();
      await c.request("sync.phoneHistoryCancel", {});
      await env.server.accounts.phoneSyncSettled(slot);

      await c.request("sync.phoneAll", {});
      await expect(c.request("sync.phoneHistory", { threadId: "friend-1" })).rejects.toThrow();
      const cancelled = c.waitEvent(
        "history.phoneSyncAll",
        5000,
        (e) => (e.data as { status: string }).status === "cancelled",
      );
      expect(await c.request("sync.phoneHistoryCancel", {})).toEqual({ cancelled: true });
      await cancelled;
      await env.server.accounts.phoneSyncSettled(slot);
      c.close();
    } finally {
      await env.cleanup();
    }
  });

  test("sync.phoneAll stores nothing that arrives after a cancel", async () => {
    const h = await helpers;
    const env = await h.makeEnv();
    try {
      const admin = await h.pairDevice(env, { name: "admin" });
      const control = await h.controlClient(env, admin);
      const slot = await h.loginQrAccount(env, control);
      control.close();
      const gw = env.factory.gateways.at(-1)!;
      let release!: () => void;
      gw.phoneSyncGate = new Promise<void>((r) => (release = r));
      gw.phoneSyncAllLateDelivery = true;
      gw.phoneSyncAllSteps = [[peerMsg("late", 1_600_000_000_000)]];
      const c = await h.accountClient(env, admin, slot);
      await c.request("sync.phoneAll", {});
      await c.request("sync.phoneHistoryCancel", {});
      release();
      await env.server.accounts.phoneSyncSettled(slot);
      expect(env.server.store.countMessages(slot, "friend-1", "user")).toBe(0);
      c.close();
    } finally {
      await env.cleanup();
    }
  });
});
