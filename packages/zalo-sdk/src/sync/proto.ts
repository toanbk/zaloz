// Decoder for the protobuf payload of phone -> web history sync batches
// (Zalo's `Sync2.Message` schema). Only the fields the web client reads
// are decoded; unknown fields are skipped. 64-bit ids stay strings.

export interface SyncAttach {
  type?: string;
  extInfo?: string;
  action?: string;
  params?: string;
  title?: string;
  href?: string;
  thumb?: string;
  description?: string;
  catId?: number;
  id?: number;
  childNumber?: number;
  remains?: string;
  zinstantData?: string;
  zinstantMsg?: string;
}

export interface SyncMention {
  uid: string;
  pos: number;
  len: number;
  type: number;
}

export interface SyncQuote {
  attach: string;
  ownerId: string;
  ts: string;
  fromD: string;
  cliMsgId: string;
  globalMsgId: string;
  msg: string;
  cliMsgType: number;
  ttl: number;
  partialQuote: string;
}

export interface SyncProperty {
  size: number;
  color: number;
  type: number;
  subType: number;
  ext: string;
}

export interface SyncMeta {
  attachs: SyncAttach[];
  mentions: SyncMention[];
  reference?: { type: number; data: string };
  quote?: SyncQuote;
  property?: SyncProperty;
  ttl: number;
}

export interface SyncMessage {
  senderId: string;
  clientId: string;
  msgStatus: number;
  msgType: number;
  timestamp: number;
  globalId: string;
  content: string;
  meta?: SyncMeta;
}

export interface SyncPartition {
  id: string;
  messages: SyncMessage[];
}

export interface SyncMessageChunk {
  platform: number;
  partitions: SyncPartition[];
}

type Field = { no: number; wt: number; v: bigint | Uint8Array };

const utf8 = new TextDecoder("utf-8");

function* fields(buf: Uint8Array): Generator<Field> {
  let p = 0;
  const varint = (): bigint => {
    let r = 0n;
    let s = 0n;
    for (let i = 0; i < 10; i++) {
      if (p >= buf.length) throw new Error("sync proto: truncated varint");
      const b = buf[p++]!;
      r |= BigInt(b & 0x7f) << s;
      if ((b & 0x80) === 0) return r;
      s += 7n;
    }
    throw new Error("sync proto: varint too long");
  };
  const take = (n: number): Uint8Array => {
    if (n < 0 || p + n > buf.length) throw new Error("sync proto: truncated field");
    const out = buf.subarray(p, p + n);
    p += n;
    return out;
  };
  while (p < buf.length) {
    const tag = Number(varint());
    const no = tag >>> 3;
    const wt = tag & 7;
    if (wt === 0) yield { no, wt, v: varint() };
    else if (wt === 2) yield { no, wt, v: take(Number(varint())) };
    else if (wt === 1) yield { no, wt, v: take(8) };
    else if (wt === 5) yield { no, wt, v: take(4) };
    else throw new Error(`sync proto: unsupported wire type ${wt}`);
  }
}

const bytesOf = (f: Field): Uint8Array =>
  f.v instanceof Uint8Array ? f.v : new Uint8Array();
const strOf = (f: Field): string => utf8.decode(bytesOf(f));
const bigOf = (f: Field): bigint => (typeof f.v === "bigint" ? f.v : 0n);
// int32 fields are sign-extended to 64 bits on the wire.
const int32Of = (f: Field): number => Number(BigInt.asIntN(32, bigOf(f)));
const u64StrOf = (f: Field): string => BigInt.asUintN(64, bigOf(f)).toString();
const i64StrOf = (f: Field): string => BigInt.asIntN(64, bigOf(f)).toString();

function decodeAttach(buf: Uint8Array): SyncAttach {
  const a: SyncAttach = {};
  for (const f of fields(buf)) {
    switch (f.no) {
      case 1: a.type = strOf(f); break;
      case 2: a.extInfo = strOf(f); break;
      case 3: a.action = strOf(f); break;
      case 4: a.params = strOf(f); break;
      case 5: a.title = strOf(f); break;
      case 6: a.href = strOf(f); break;
      case 7: a.thumb = strOf(f); break;
      case 8: a.description = strOf(f); break;
      case 9: a.catId = int32Of(f); break;
      case 10: a.id = int32Of(f); break;
      case 11: a.childNumber = int32Of(f); break;
      case 12: a.remains = strOf(f); break;
      case 13: a.zinstantData = strOf(f); break;
      case 14: a.zinstantMsg = strOf(f); break;
    }
  }
  return a;
}

function decodeMention(buf: Uint8Array): SyncMention {
  const m: SyncMention = { uid: "", pos: 0, len: 0, type: 0 };
  for (const f of fields(buf)) {
    if (f.no === 1) m.uid = strOf(f);
    else if (f.no === 2) m.pos = int32Of(f);
    else if (f.no === 3) m.len = int32Of(f);
    else if (f.no === 4) m.type = int32Of(f);
  }
  return m;
}

function decodeQuote(buf: Uint8Array): SyncQuote {
  const q: SyncQuote = {
    attach: "",
    ownerId: "",
    ts: "0",
    fromD: "",
    cliMsgId: "0",
    globalMsgId: "0",
    msg: "",
    cliMsgType: 0,
    ttl: 0,
    partialQuote: "",
  };
  for (const f of fields(buf)) {
    switch (f.no) {
      case 1: q.attach = strOf(f); break;
      case 2: q.ownerId = strOf(f); break;
      case 3: q.ts = i64StrOf(f); break;
      case 4: q.fromD = strOf(f); break;
      case 5: q.cliMsgId = u64StrOf(f); break;
      case 6: q.globalMsgId = u64StrOf(f); break;
      case 7: q.msg = strOf(f); break;
      case 8: q.cliMsgType = int32Of(f); break;
      case 9: q.ttl = Number(bigOf(f)); break;
      case 10: q.partialQuote = strOf(f); break;
    }
  }
  return q;
}

function decodeProperty(buf: Uint8Array): SyncProperty {
  const p: SyncProperty = { size: 0, color: 0, type: 0, subType: 0, ext: "" };
  for (const f of fields(buf)) {
    if (f.no === 1) p.size = int32Of(f);
    else if (f.no === 2) p.color = int32Of(f);
    else if (f.no === 3) p.type = int32Of(f);
    else if (f.no === 4) p.subType = int32Of(f);
    else if (f.no === 5) p.ext = strOf(f);
  }
  return p;
}

function decodeMeta(buf: Uint8Array): SyncMeta {
  const m: SyncMeta = { attachs: [], mentions: [], ttl: 0 };
  for (const f of fields(buf)) {
    switch (f.no) {
      case 1: m.attachs.push(decodeAttach(bytesOf(f))); break;
      case 2: m.mentions.push(decodeMention(bytesOf(f))); break;
      case 3: {
        const r = { type: 0, data: "" };
        for (const g of fields(bytesOf(f))) {
          if (g.no === 1) r.type = int32Of(g);
          else if (g.no === 2) r.data = strOf(g);
        }
        m.reference = r;
        break;
      }
      case 4: m.quote = decodeQuote(bytesOf(f)); break;
      case 5: m.property = decodeProperty(bytesOf(f)); break;
      case 6: m.ttl = Number(bigOf(f)); break;
    }
  }
  return m;
}

function decodeMessage(buf: Uint8Array): SyncMessage {
  const m: SyncMessage = {
    senderId: "",
    clientId: "0",
    msgStatus: 0,
    msgType: 0,
    timestamp: 0,
    globalId: "0",
    content: "",
  };
  for (const f of fields(buf)) {
    switch (f.no) {
      case 1: m.senderId = strOf(f); break;
      case 2: m.clientId = u64StrOf(f); break;
      case 3: m.msgStatus = int32Of(f); break;
      case 4: m.msgType = int32Of(f); break;
      case 5: m.timestamp = Number(bigOf(f)); break;
      case 6: m.globalId = i64StrOf(f); break;
      case 7: m.content = strOf(f); break;
      case 8: m.meta = decodeMeta(bytesOf(f)); break;
    }
  }
  return m;
}

// Decodes one decrypted, decompressed message chunk (`SyncChunk`).
export function decodeMessageChunk(buf: Uint8Array): SyncMessageChunk {
  const chunk: SyncMessageChunk = { platform: 0, partitions: [] };
  for (const f of fields(buf)) {
    if (f.no === 1) chunk.platform = int32Of(f);
    else if (f.no === 2) {
      const part: SyncPartition = { id: "", messages: [] };
      for (const g of fields(bytesOf(f))) {
        if (g.no === 1) part.id = strOf(g);
        else if (g.no === 2) part.messages.push(decodeMessage(bytesOf(g)));
      }
      chunk.partitions.push(part);
    }
  }
  return chunk;
}

export const SyncConversationType = { OneOne: 1, Group: 2 } as const;

// `Sync2.Conversation.Conversation`: one row of the phone's conversation list.
export interface SyncConversation {
  // Global id of the peer or group.
  convId: string;
  convType: number;
  respondedByMe: boolean;
  lastTs: number;
  lastGlobalId: string;
  lastClientId: string;
}

export interface SyncConversationChunk {
  platform: number;
  conversations: SyncConversation[];
}

// Decodes one decrypted, decompressed conversation-list chunk.
export function decodeConversationChunk(buf: Uint8Array): SyncConversationChunk {
  const chunk: SyncConversationChunk = { platform: 0, conversations: [] };
  for (const f of fields(buf)) {
    if (f.no === 1) chunk.platform = int32Of(f);
    else if (f.no === 2) {
      const c: SyncConversation = {
        convId: "",
        convType: 0,
        respondedByMe: false,
        lastTs: 0,
        lastGlobalId: "0",
        lastClientId: "0",
      };
      for (const g of fields(bytesOf(f))) {
        switch (g.no) {
          case 1: c.convId = strOf(g); break;
          case 2: c.convType = int32Of(g); break;
          case 3: c.respondedByMe = bigOf(g) !== 0n; break;
          case 4: c.lastTs = Number(bigOf(g)); break;
          case 5: c.lastGlobalId = u64StrOf(g); break;
          case 6: c.lastClientId = u64StrOf(g); break;
        }
      }
      chunk.conversations.push(c);
    }
  }
  return chunk;
}

// Splits a downloaded batch file into its chunks: repeated
// `[u32 little-endian length][chunk bytes]`.
export function splitBatchChunks(file: Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = [];
  const dv = new DataView(file.buffer, file.byteOffset, file.byteLength);
  let p = 0;
  while (p < file.length) {
    if (p + 4 > file.length) throw new Error("sync batch: truncated length prefix");
    const len = dv.getUint32(p, true);
    p += 4;
    if (p + len > file.length) throw new Error("sync batch: truncated chunk");
    out.push(file.subarray(p, p + len));
    p += len;
  }
  return out;
}
