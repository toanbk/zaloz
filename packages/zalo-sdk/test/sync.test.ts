import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  buildHistorySyncPayload,
  decodeConversationChunk,
  decodeMessageChunk,
  groupPartition,
  syncWindowStart,
  loadSyncCrypto,
  newSyncId,
  oneOnePartition,
  parseSyncControl,
  splitBatchChunks,
  syncMessageToTMessage,
  type SyncIdMap,
  type SyncMessage,
} from "../src/index.ts";

// ---- tiny protobuf writer for fixtures ----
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
type F = [no: number, v: number | bigint | string | Uint8Array];
function msg(...fs: F[]): Uint8Array {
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

const SELF = "100";
const PEER = "200";
const ids: SyncIdMap = {
  selfUid: SELF,
  threadId: PEER,
  uidOf: (g) => ({ gSelf: SELF, gPeer: PEER })[g],
};

describe("sync proto", () => {
  test("decodes partitions, messages and metadata", () => {
    const attach = msg([1, "1"], [3, "rtf"], [4, '{"a":1}'], [5, "title"], [11, 2]);
    const quote = msg([2, "gPeer"], [3, 1700000000000n], [6, 77n], [7, "quoted"], [8, 1]);
    const meta = msg([1, attach], [2, msg([1, "gPeer"], [2, 0], [3, 4])], [4, quote], [6, 3600]);
    const m = msg(
      [1, "gSelf"],
      [2, 123456789012345n],
      [4, 0],
      [5, 1764300000000n],
      [6, 9876543210987654n],
      [7, "hello"],
      [8, meta],
    );
    const chunk = decodeMessageChunk(msg([1, 1], [2, msg([1, "oneone/gPeer"], [2, m])]));
    expect(chunk.platform).toBe(1);
    expect(chunk.partitions).toHaveLength(1);
    const [p] = chunk.partitions;
    expect(p!.id).toBe("oneone/gPeer");
    const got = p!.messages[0]!;
    expect(got.senderId).toBe("gSelf");
    expect(got.clientId).toBe("123456789012345");
    expect(got.globalId).toBe("9876543210987654");
    expect(got.timestamp).toBe(1764300000000);
    expect(got.content).toBe("hello");
    expect(got.meta?.attachs[0]).toMatchObject({ type: "1", action: "rtf", childNumber: 2 });
    expect(got.meta?.mentions[0]).toMatchObject({ uid: "gPeer", pos: 0, len: 4 });
    expect(got.meta?.quote).toMatchObject({ ownerId: "gPeer", globalMsgId: "77", msg: "quoted" });
    expect(got.meta?.ttl).toBe(3600);
  });

  test("negative int32 is sign-extended", () => {
    const m = decodeMessageChunk(msg([2, msg([2, msg([4, -1n])])]));
    expect(m.partitions[0]!.messages[0]!.msgType).toBe(-1);
  });

  test("truncated input throws", () => {
    expect(() => decodeMessageChunk(new Uint8Array([0x12, 0x05, 0x01]))).toThrow();
  });

  test("decodes the conversation list", () => {
    const one = msg([1, "gPeer"], [2, 1], [3, 1], [4, 1764300000000n], [5, 99n], [6, 7n]);
    const grp = msg([1, "gGroup"], [2, 2], [4, 1764200000000n]);
    const c = decodeConversationChunk(msg([1, 1], [2, one], [2, grp]));
    expect(c.platform).toBe(1);
    expect(c.conversations).toEqual([
      { convId: "gPeer", convType: 1, respondedByMe: true, lastTs: 1764300000000, lastGlobalId: "99", lastClientId: "7" },
      { convId: "gGroup", convType: 2, respondedByMe: false, lastTs: 1764200000000, lastGlobalId: "0", lastClientId: "0" },
    ]);
  });

  test("splits length-prefixed batch chunks", () => {
    const file = new Uint8Array([2, 0, 0, 0, 9, 8, 1, 0, 0, 0, 7]);
    const parts = splitBatchChunks(file);
    expect(parts.map((p) => [...p])).toEqual([[9, 8], [7]]);
    expect(() => splitBatchChunks(new Uint8Array([5, 0, 0, 0, 1]))).toThrow();
    expect(() => splitBatchChunks(new Uint8Array([5, 0]))).toThrow();
  });
});

describe("sync protocol", () => {
  test("builds the cmd 590 payload", () => {
    const p = buildHistorySyncPayload({
      syncId: "s".repeat(32),
      ikPublic: new Uint8Array([1, 2]),
      ekPublic: new Uint8Array([3]),
      deviceName: "Chrome - macOS",
      queries: [{ partition: oneOnePartition("gPeer"), from: 0, to: 5, limit: 50 }],
    });
    expect(p).toEqual({
      syncId: "s".repeat(32),
      syncType: 0,
      ek: "Aw==",
      ik: "AQI=",
      toDevice: 0,
      tempKey: "",
      deviceName: "Chrome - macOS",
      req: {
        type: "message",
        priority: 1,
        batchSize: 2000,
        queries: [{ partition: "oneone/gPeer", from: 0, to: 5, limit: 50 }],
      },
      ver: 1,
      ussidx: 0,
    });
    expect(newSyncId()).toMatch(/^[A-Za-z0-9_-]{32}$/);
  });

  test("builds a conversation-list request and the sync window", () => {
    const p = buildHistorySyncPayload({
      syncId: "s",
      ikPublic: new Uint8Array([1]),
      ekPublic: new Uint8Array([2]),
      deviceName: "d",
      type: "conversation",
      priority: 1,
      ussidx: 0,
      queries: [{ partition: "", from: 1, to: Number.MAX_SAFE_INTEGER, limit: 2147483647 }],
    }) as { req: { type: string; priority: number } };
    expect(p.req.type).toBe("conversation");
    expect(p.req.priority).toBe(1);
    expect(groupPartition("g")).toBe("group/g");
    const start = new Date(syncWindowStart(new Date(2026, 10, 28, 22, 30)));
    expect([start.getFullYear(), start.getMonth(), start.getDate(), start.getHours(), start.getMinutes()]).toEqual([2026, 10, 14, 0, 0]);
  });

  test("parses transfer_sync2 controls", () => {
    const ctl = (act: string, data: unknown) => ({
      content: { act_type: "transfer_sync2", act, data },
    });
    expect(parseSyncControl({ content: { act_type: "voip" } })).toBeNull();
    expect(parseSyncControl(ctl("transfer_status", { syncId: "x", status: 3, fromDevice: 0 }))).toEqual(
      { kind: "status", syncId: "x", status: 3, fromDevice: 0 },
    );
    expect(
      parseSyncControl(
        ctl("upload_batch", JSON.stringify({ syncId: "x", idx: 1, isLast: true, err: 0, msgUrl: "u", batchType: 2 })),
      ),
    ).toEqual({ kind: "batch", syncId: "x", idx: 1, isLast: true, err: 0, msgUrl: "u", batchType: 2 });
    expect(parseSyncControl(ctl("transfer_error", { syncId: "x", errorCode: 1107 }))).toEqual({
      kind: "error",
      syncId: "x",
      err: 1107,
    });
  });
});

describe("sync convert", () => {
  const base: SyncMessage = {
    senderId: "gPeer",
    clientId: "11",
    msgStatus: 0,
    msgType: 0,
    timestamp: 1764300000000,
    globalId: "22",
    content: "hi",
  };

  test("text from the peer", () => {
    const r = syncMessageToTMessage(base, ids)!;
    expect(r.isSelf).toBe(false);
    expect(r.data).toMatchObject({
      msgId: "22",
      cliMsgId: "11",
      msgType: "webchat",
      uidFrom: PEER,
      idTo: SELF,
      ts: "1764300000000",
      content: "hi",
    });
  });

  test("photo from self maps the attachment", () => {
    const r = syncMessageToTMessage(
      {
        ...base,
        senderId: "gSelf",
        msgType: 3,
        content: "",
        meta: {
          attachs: [{ href: "https://f.zdn.vn/a.jpg", thumb: "t", params: "{}", childNumber: 0 }],
          mentions: [],
          ttl: 0,
        },
      },
      ids,
    )!;
    expect(r.isSelf).toBe(true);
    expect(r.data.idTo).toBe(PEER);
    expect(r.data.msgType).toBe("chat.photo");
    expect(r.data.content).toMatchObject({ href: "https://f.zdn.vn/a.jpg", childnumber: 0, title: "" });
  });

  test("quote owner and mentions map to uids", () => {
    const r = syncMessageToTMessage(
      {
        ...base,
        meta: {
          attachs: [],
          mentions: [{ uid: "gSelf", pos: 0, len: 2, type: 0 }],
          quote: {
            attach: "",
            ownerId: "gSelf",
            ts: "1",
            fromD: "",
            cliMsgId: "3",
            globalMsgId: "4",
            msg: "q",
            cliMsgType: 1,
            ttl: 0,
            partialQuote: "",
          },
          ttl: 60000,
        },
      },
      ids,
    )!;
    expect(r.data.quote?.ownerId).toBe(SELF);
    expect(r.data.mentions?.[0]?.uid).toBe(SELF);
    expect(r.data.ttl).toBe(60000);
  });

  test("group messages are addressed to the group", () => {
    const gids: SyncIdMap = { ...ids, threadId: "g9", isGroup: true };
    const fromPeer = syncMessageToTMessage(base, gids)!;
    expect(fromPeer.isSelf).toBe(false);
    expect(fromPeer.data).toMatchObject({ uidFrom: PEER, idTo: "g9" });
    const fromSelf = syncMessageToTMessage({ ...base, senderId: "gSelf" }, gids)!;
    expect(fromSelf.isSelf).toBe(true);
    expect(fromSelf.data.idTo).toBe("g9");
  });

  test("drops unknown types and unknown senders", () => {
    expect(syncMessageToTMessage({ ...base, msgType: 36 }, ids)).toBeNull();
    expect(syncMessageToTMessage({ ...base, senderId: "gOther" }, ids)).toBeNull();
    expect(syncMessageToTMessage({ ...base, msgType: 24, meta: { attachs: [{ params: "{}" }], mentions: [], ttl: 0 } }, ids)).toBeNull();
  });
});

// Downloads Zalo's binary, so it only runs when asked.
const ONLINE = process.env.ZALOS_TEST_SYNC_WASM === "1";
describe.skipIf(!ONLINE)("sync wasm (online)", () => {
  test("round trip through the pinned libzproto build", async () => {
    const url =
      "https://chat.zalo.me/libs/libzproto_wasm_bg.5ea0fb2c9af4a45bc7882b71307b6f83.wasm";
    const bytes = new Uint8Array(await (await fetch(url)).arrayBuffer());
    expect(createHash("sha256").update(bytes).digest("hex").slice(0, 16)).toBe("398a2016ede72d1e");
    const c = await loadSyncCrypto(bytes);
    const web = { ik: c.generateKeyPair(), ek: c.generateKeyPair() };
    const phone = c.generateKeyPair();
    const meta = c.createMetadataCipher(enc.encode("m"), phone.publicKey, phone.privateKey, web.ik.publicKey, web.ek.publicKey);
    const d = c.decryptMetadata(meta.ciphertext, web.ik.publicKey, web.ik.privateKey, web.ek.privateKey);
    expect(new TextDecoder().decode(d.plaintext)).toBe("m");
    const ct = c.encryptMessage(enc.encode("chunk"), meta.sessionRecord);
    expect(new TextDecoder().decode(c.decryptMessage(ct, d.sessionRecord))).toBe("chunk");
    expect(() => c.decryptMessage(new Uint8Array(8), d.sessionRecord)).toThrow(/libzproto error/);
  });
});
