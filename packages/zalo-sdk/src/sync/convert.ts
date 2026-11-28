// Turns a decoded sync message into the same `TMessage` shape live WS
// messages use, following Zalo Web's own conversion so downstream
// normalisation is shared. Synced ids are global ("noised") ids; the
// caller maps them to uids.

import type { TMessage, TQuote } from "../models/events.ts";
import type { SyncAttach, SyncMessage } from "./proto.ts";

// Sync message type -> server msgType, as in Zalo Web. Types missing here
// (undo, chat info, ...) are dropped the same way the web client drops them.
export const SYNC_MSG_TYPES: Readonly<Record<number, string>> = {
  0: "webchat",
  2: "chat.doodle",
  3: "chat.photo",
  4: "chat.photo",
  6: "chat.voice",
  10: "chat.sticker",
  12: "chat.recommended",
  15: "chat.list.action",
  18: "chat.location.new",
  19: "chat.video.msg",
  22: "share.file",
  23: "chat.gif",
  24: "chat.webcontent",
  25: "chat.video.live.msg",
  31: "chat.photo",
  33: "chat.delete",
  53: "chat.webcontent.v2",
};

export interface SyncIdMap {
  selfUid: string;
  // Peer uid of a 1-1 thread, or the group id of a group thread.
  threadId: string;
  isGroup?: boolean;
  // Global id -> uid; undefined when unknown.
  uidOf(globalId: string): string | undefined;
}

export interface ConvertedSyncMessage {
  isSelf: boolean;
  data: TMessage;
}

const strOr = (v: unknown, d = ""): string =>
  typeof v === "string" && v !== "" ? v : d;

// Attachment as the server payload names it (`childnumber`, defaults "").
function attachContent(a: SyncAttach | undefined): Record<string, unknown> {
  if (a === undefined) return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(a)) {
    if (v === undefined || k === "childNumber") continue;
    out[k] = v;
  }
  out.childnumber = a.childNumber ?? 0;
  for (const k of ["action", "description", "title", "href", "thumb", "type", "params"]) {
    out[k] = strOr(out[k]);
  }
  return out;
}

export function syncMessageToTMessage(
  m: SyncMessage,
  ids: SyncIdMap,
): ConvertedSyncMessage | null {
  const msgType = SYNC_MSG_TYPES[m.msgType];
  if (msgType === undefined) return null;
  const from = ids.uidOf(m.senderId);
  if (from === undefined) return null;
  const isSelf = from === ids.selfUid;
  const meta = m.meta;
  const first = meta?.attachs[0];

  let content: TMessage["content"] = m.content;
  switch (m.msgType) {
    case 0:
      // Rich text arrives as an "rtf" attach; keep the plain text.
      break;
    case 15:
      content = { attachs: (meta?.attachs ?? []).map(attachContent) } as never;
      break;
    case 24:
      if (first?.params === undefined || !first.params.includes("pcItem")) return null;
      content = attachContent(first) as never;
      break;
    case 53:
      content = {
        zinstant_msg: strOr(first?.zinstantMsg),
        zinstant_data: strOr(first?.zinstantData),
        action: strOr(first?.action),
      } as never;
      break;
    case 12: {
      const c = attachContent(first);
      if (c.action === "recommened.user" || c.action === "recommened.vip") {
        c.params = ids.uidOf(String(c.params)) ?? c.params;
      }
      content = c as never;
      break;
    }
    case 25:
    case 33:
      break;
    default:
      content = attachContent(first) as never;
  }

  const q = meta?.quote;
  const quote: TQuote | undefined =
    q === undefined
      ? undefined
      : {
          ownerId: ids.uidOf(q.ownerId) ?? q.ownerId,
          cliMsgId: q.cliMsgId,
          globalMsgId: q.globalMsgId,
          cliMsgType: q.cliMsgType,
          ts: q.ts,
          msg: q.msg,
          attach: q.attach,
          fromD: q.fromD,
          ttl: q.ttl,
        };
  const mentions =
    meta !== undefined && meta.mentions.length > 0
      ? meta.mentions.map((x) => ({
          uid: x.uid === "-1" ? "-1" : (ids.uidOf(x.uid) ?? x.uid),
          pos: x.pos,
          len: x.len,
          type: x.type,
        }))
      : undefined;

  const data: TMessage = {
    msgId: m.globalId,
    cliMsgId: m.clientId,
    msgType,
    uidFrom: from,
    // As in Zalo Web: a group message is addressed to the group; a 1-1
    // message to the other party.
    idTo: ids.isGroup === true || isSelf ? ids.threadId : ids.selfUid,
    dName: "",
    ts: String(m.timestamp),
    notify: "1",
    content,
    ...(quote !== undefined ? { quote } : {}),
    ...(mentions !== undefined ? { mentions: mentions as TMessage["mentions"] } : {}),
    ...(meta?.property !== undefined ? { propertyExt: { ...meta.property } } : {}),
    ...(meta !== undefined && meta.ttl > 0 ? { ttl: meta.ttl } : {}),
  };
  return { isSelf, data };
}
