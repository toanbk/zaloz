// One-shot probe of Zalo's full-account phone sync (sync-v2), mimicking Zalo Web:
// session A = conversation list (ussidx 0), session B = messages of 2 small
// conversations (ussidx 1, priority LOW). Answers: does B need a second phone
// confirmation; conversation list shape; group globalId coverage; gid/decrypt shape.
// Run only while the zalos server container is stopped (one WS session per account).
// Prints counts, sizes, status codes and field names only: never ids, content or keys.
import { Database } from "bun:sqlite";
import {
  Zalo,
  decodeMessageChunk,
  newSyncId,
  parseSyncControl,
  splitBatchChunks,
} from "@zalos/zalo-sdk";
import { decryptCredentials, loadCredentialsKey } from "/opt/zalos/src/store/at-rest-cipher.ts";
import { loadVerifiedSyncCrypto, syncWasmSource } from "/opt/zalos/src/gateway/sync-wasm.ts";

const t0 = Date.now();
const log = (...a: unknown[]) => console.log(`[probe +${Math.round((Date.now() - t0) / 1000)}s]`, ...a);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const pace = () => sleep(300);
const shape = (v: unknown, depth = 0): unknown => {
  if (Array.isArray(v)) return v.length ? [shape(v[0], depth + 1), `len=${v.length}`] : [];
  if (v && typeof v === "object") {
    if (depth > 2) return "{…}";
    const keys = Object.keys(v);
    const o: Record<string, unknown> = {};
    for (const k of keys.slice(0, 3)) o[/^\d+$|^[A-Za-z0-9_-]{16,}$/.test(k) ? "<id>" : k] = shape((v as any)[k], depth + 1);
    if (keys.length > 3) o["…"] = `${keys.length} keys`;
    return o;
  }
  return typeof v;
};

// ---- minimal protobuf reader for Sync2.Conversation ----
function* fields(buf: Uint8Array): Generator<[number, number, any]> {
  let p = 0;
  const varint = () => { let r = 0n, s = 0n; for (;;) { const b = buf[p++]!; r |= BigInt(b & 0x7f) << s; if (!(b & 0x80)) return r; s += 7n; } };
  while (p < buf.length) {
    const tag = Number(varint()); const no = tag >> 3, wt = tag & 7;
    if (wt === 0) yield [no, wt, varint()];
    else if (wt === 2) { const n = Number(varint()); yield [no, wt, buf.subarray(p, p + n)]; p += n; }
    else if (wt === 1) { yield [no, wt, buf.subarray(p, p + 8)]; p += 8; }
    else if (wt === 5) { yield [no, wt, buf.subarray(p, p + 4)]; p += 4; }
    else throw new Error(`wire type ${wt}`);
  }
}
type Conv = { convId: string; convType: number; lastTs: number };
const convFieldsSeen = new Set<number>();
function decodeConversations(buf: Uint8Array): Conv[] {
  const out: Conv[] = [];
  for (const [no, , v] of fields(buf)) {
    if (no !== 2) continue;
    const c: Conv = { convId: "", convType: 0, lastTs: 0 };
    for (const [cno, , cv] of fields(v)) {
      convFieldsSeen.add(cno);
      if (cno === 1) c.convId = new TextDecoder().decode(cv);
      if (cno === 2) c.convType = Number(cv);
      if (cno === 4) c.lastTs = Number(cv);
    }
    out.push(c);
  }
  return out;
}

// ---- credentials (read-only) ----
const db = new Database("/var/lib/zalos/zalos.db", { readonly: true });
const acct = db.query("SELECT slot, credentials_json FROM accounts WHERE kind = 'personal' AND credentials_json != '' LIMIT 1").get() as any;
db.close();
if (!acct) throw new Error("no personal account");
const creds = JSON.parse(decryptCredentials(loadCredentialsKey(), acct.slot, acct.credentials_json));
const crypto = await loadVerifiedSyncCrypto(syncWasmSource());
log("wasm verified");

const zalo = new Zalo({ selfListen: true, checkUpdate: false, logging: false });
const api: any = await zalo.login({ imei: creds.imei, cookie: creds.cookie, userAgent: creds.userAgent });
const l = api.listener;
const raw: any[] = [];
l.on("control", (item: any) => {
  if (item?.content?.act_type !== "transfer_sync2") return;
  raw.push(item);
});
l.on("raw_frame", (f: any) => {
  if (f.cmd === 590 || f.cmd === 591) log(`frame cmd=${f.cmd} error_code=${f.data?.error_code}`);
});
const connected = new Promise<void>((res) => l.once("connected", () => res()));
l.start();
await connected;
log("ws connected");

// Zalo Web: from = 00:00 of the day 14 days ago, to = MAX_SAFE_INTEGER, limit -1 -> 2^31-1.
const d = new Date(); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - 14);
const FROM = d.getTime(), TO = Number.MAX_SAFE_INTEGER, UNLIMITED = 2147483647;

type SessionResult = { confirmedBy: string; statuses: number[]; batches: number; chunks: Uint8Array[]; done: boolean };
async function runSession(label: string, type: "conversation" | "message", priority: number, queries: unknown[], ussidx: number, confirmWaitMs: number): Promise<SessionResult> {
  const ik = crypto.generateKeyPair(), ek = crypto.generateKeyPair();
  const syncId = newSyncId();
  const payload = {
    syncId, syncType: 0,
    ek: Buffer.from(ek.publicKey).toString("base64"), ik: Buffer.from(ik.publicKey).toString("base64"),
    toDevice: 0, tempKey: "", deviceName: "Chrome - macOS",
    req: { type, priority, queries, batchSize: 2000 },
    ver: 1, ussidx,
  };
  const res: SessionResult = { confirmedBy: "none", statuses: [], batches: 0, chunks: [], done: false };
  try { await l.requestCommand(590, 0, { data: payload }, 15_000); log(`${label}: 590 accepted`); }
  catch (e) { log(`${label}: 590 failed: ${(e as Error).message}`); return res; }
  let record: Uint8Array | null = null;
  const pending: any[] = []; const seen = new Set<number>(); let lastIdx = -1;
  let deadline = Date.now() + confirmWaitMs;
  while (Date.now() < deadline) {
    const item = raw.shift();
    if (!item) { await sleep(200); continue; }
    const e = parseSyncControl(item);
    if (!e || e.syncId !== syncId) continue;
    if (e.kind === "status") {
      res.statuses.push(e.status);
      log(`${label}: status ${e.status}`);
      if (e.status === 3) { log(`${label}: phone asks for confirmation`); deadline = Date.now() + 180_000; }
      if ([1, 4, 5].includes(e.status) && res.confirmedBy === "none") res.confirmedBy = `status ${e.status}`;
      if ([6, 7, 8, 9, 10].includes(e.status)) break;
      if ([1, 4, 5].includes(e.status)) deadline = Date.now() + 60_000;
      continue;
    }
    if (e.kind === "error") { log(`${label}: transfer_error ${e.err}`); break; }
    if (e.kind !== "batch") continue;
    if (res.confirmedBy === "none") res.confirmedBy = "batch without status";
    deadline = Date.now() + 60_000;
    const scopes = item?.content?.data?.scopes ?? (typeof item?.content?.data === "string" ? JSON.parse(item.content.data).scopes : undefined);
    log(`${label}: batch idx=${e.idx} type=${e.batchType} isLast=${e.isLast} err=${e.err} scopes=${Array.isArray(scopes) ? scopes.length : "n/a"}`);
    if (e.err !== 0 || !e.msgUrl || seen.has(e.idx)) continue;
    seen.add(e.idx); if (e.isLast) lastIdx = e.idx;
    if (e.batchType === 2) pending.unshift(e); else pending.push(e);
    while (pending.length && (record || pending[0].batchType === 2)) {
      const b = pending.shift();
      const file = new Uint8Array(await (await fetch(b.msgUrl, { headers: { "user-agent": creds.userAgent } })).arrayBuffer());
      res.batches++;
      for (const chunk of splitBatchChunks(file)) {
        if (b.batchType === 2) { record = crypto.decryptMetadata(chunk, ik.publicKey, ik.privateKey, ek.privateKey).sessionRecord; continue; }
        res.chunks.push(Bun.zstdDecompressSync(crypto.decryptMessage(chunk, record!)));
      }
    }
    if (lastIdx >= 0 && seen.size >= lastIdx + 1 && !pending.length) { res.done = true; break; }
  }
  try { await l.requestCommand(591, 0, { data: { syncId, toDevice: 0, reason: res.done ? 1 : 0 } }, 5_000); log(`${label}: 591 sent reason=${res.done ? 1 : 0}`); }
  catch (e) { log(`${label}: 591 failed: ${(e as Error).message}`); }
  log(`${label}: confirmedBy=${res.confirmedBy} batches=${res.batches} chunks=${res.chunks.length} done=${res.done}`);
  return res;
}

// ---- session A: conversation list ----
const A = await runSession("A(conv)", "conversation", 1, [{ partition: "", from: FROM, to: TO, limit: UNLIMITED }], 0, 200_000);
const convs = A.chunks.flatMap((c) => decodeConversations(c));
const ones = convs.filter((c) => c.convType === 1), groups = convs.filter((c) => c.convType === 2);
const day = (t: number) => (t ? new Date(t).toISOString().slice(0, 10) : "-");
log(`conversations total=${convs.length} oneone=${ones.length} group=${groups.length} other=${convs.length - ones.length - groups.length} fields=${[...convFieldsSeen].sort()}`);
if (convs.length) log(`lastTs range ${day(Math.min(...convs.map((c) => c.lastTs)))} .. ${day(Math.max(...convs.map((c) => c.lastTs)))} (from=${day(FROM)})`);

// ---- id mapping: 1-1 globalIds -> uids (Zalo Web batches 100) ----
let decShapeLogged = false, mappedOnes = 0;
for (let i = 0; i < ones.length; i += 100) {
  await pace();
  try {
    const r: any = await api.extras.decryptGroupId(ones.slice(i, i + 100).map((c) => c.convId));
    if (!decShapeLogged) { log("gid/decrypt shape", JSON.stringify(shape(r))); decShapeLogged = true; }
    const vals = Array.isArray(r) ? r : Object.values(r?.data ?? r ?? {});
    mappedOnes += vals.filter((v: any) => v && (typeof v === "string" ? v !== "" : true)).length;
  } catch (e) { log("gid/decrypt failed:", (e as Error).message); }
}
log(`oneone mapped (approx) ${mappedOnes}/${ones.length}`);

// ---- groups: globalId coverage from group info ----
await pace();
const all: any = await api.getAllGroups();
const gids = Object.keys(all?.gridVerMap ?? {});
const groupGlobal = new Set<string>(); let withGlobal = 0;
for (let i = 0; i < gids.length; i += 50) {
  await pace();
  const info: any = await api.getGroupInfo(gids.slice(i, i + 50));
  for (const g of Object.values(info?.gridInfoMap ?? {}) as any[]) if (g?.globalId) { withGlobal++; groupGlobal.add(String(g.globalId)); }
}
log(`groups joined=${gids.length} withGlobalId=${withGlobal}; group convs matched=${groups.filter((g) => groupGlobal.has(g.convId)).length}/${groups.length}`);

// ---- session B: messages of 2 small conversations (least recent first) ----
const pick = [...ones].sort((a, b) => a.lastTs - b.lastTs).slice(0, 1).concat([...groups].sort((a, b) => a.lastTs - b.lastTs).slice(0, 1));
if (pick.length < 2) pick.push(...[...ones].sort((a, b) => a.lastTs - b.lastTs).slice(1, 3 - pick.length));
const queries = pick.map((c) => ({ partition: `${c.convType === 2 ? "group" : "oneone"}/${c.convId}`, from: FROM, to: TO, limit: UNLIMITED }));
log(`B picks: ${pick.map((c) => (c.convType === 2 ? "group" : "oneone")).join(",")}`);
const B = await runSession("B(msg)", "message", 2, queries, 1, 60_000);
let msgs = 0, zeroGid = 0; const senders = new Set<string>(); const perKind: Record<string, number> = {};
for (const c of B.chunks) for (const p of decodeMessageChunk(c).partitions) {
  const kind = p.id.split("/")[0]!; perKind[kind] = (perKind[kind] ?? 0) + p.messages.length;
  for (const m of p.messages) { msgs++; senders.add(m.senderId); if (!(Number(m.globalId) > 0)) zeroGid++; }
}
log(`B messages=${msgs} perKind=${JSON.stringify(perKind)} distinctSenders=${senders.size} globalId<=0=${zeroGid}`);
if (senders.size) {
  await pace();
  try { const r: any = await api.extras.decryptGroupId([...senders].slice(0, 100)); log("sender decrypt shape", JSON.stringify(shape(r))); }
  catch (e) { log("sender decrypt failed:", (e as Error).message); }
}
log(`VERDICT second confirmation: ${B.statuses.includes(3) ? "REQUIRED (status 3 seen)" : B.confirmedBy !== "none" ? "NOT required" : "unknown (no response)"}`);
l.stop();
process.exit(0);
