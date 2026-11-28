# Phone -> zalos history sync (Zalo sync-v2)

How zalos pulls chat history from the user's phone, what it was copied
from, and how to redo the research when Zalo changes its web client. The
RPC surface (`sync.phoneHistory`, `sync.phoneAll`, the `history.*` events)
is in [DESIGN.md](DESIGN.md); this page is the protocol and maintenance
reference.

Everything here was read from Zalo Web's public bundle (`chat.zalo.me`,
no login) and verified against a real phone on 2026-11-28. There is no
public documentation; when Zalo's behaviour and this page disagree, Zalo
wins and this page needs updating.

## 1. Code map

| Concern | File |
|---|---|
| Request payload, priorities, sync window, partitions | `packages/zalo-sdk/src/sync/protocol.ts` |
| Protobuf decoders (messages, conversation list), batch file split | `packages/zalo-sdk/src/sync/proto.ts` |
| Sync message -> live `TMessage` shape | `packages/zalo-sdk/src/sync/convert.ts` |
| Calls into Zalo's `libzproto` WASM | `packages/zalo-sdk/src/sync/wasm.ts` |
| WASM download, SSRF-guarded, sha256 pin | `server/src/gateway/sync-wasm.ts` |
| Session runner, 1-1 sync, full-account sync | `server/src/gateway/phone-sync.ts` |
| Gateway glue (id mapping, transport) | `server/src/gateway/zca.ts` (`syncPhoneHistory`, `syncPhoneAll`) |
| Ingest, lock, progress events | `server/src/accounts/manager.ts` (`startPhoneSync`, `startPhoneSyncAll`) |
| Research tools (bundle reading, live probe) | `scripts/zalo-research/` |

## 2. Protocol

```mermaid
sequenceDiagram
  participant W as zalos (web session)
  participant Z as Zalo WS
  participant P as Phone
  W->>W: new IK, EK key pairs per session (libzproto)
  W->>Z: cmd 590 {data: payload}
  Z-->>W: response {error_code}
  Z-->>W: control transfer_sync2 transfer_status 3 (waiting confirm)
  P->>P: user taps confirm
  Z-->>W: transfer_status 4 (confirmed)
  Z-->>W: upload_batch {idx, isLast, err, msgUrl, batchType, scopes}
  W->>W: GET msgUrl -> split -> decrypt -> zstd -> protobuf
  W->>Z: cmd 591 {data: {syncId, toDevice: 0, reason}}
```

### 2.1 Request (WS cmd 590, subCmd 0)

```js
{ data: {
  syncId,            // random 32 chars, new per session
  syncType: 0,       // SyncFull; Zalo Web never sends SyncOnDemand (1)
  ek, ik,            // base64 public keys, fresh per session, never stored
  toDevice: 0,       // mobile
  tempKey: "",       // only set for the auto sync right after QR login
  deviceName,        // "Chrome - macOS", derived from the stored user agent
  req: { type, priority, batchSize: 2000, queries: [{ partition, from, to, limit }] },
  ver: 1,
  ussidx,            // 0, 1, 2 ... across the sessions of one sync run
} }
```

- `type` is `"conversation"` or `"message"`; one request never mixes types
  or priorities.
- `priority`: High 0 (preview), Normal 1 (conversation list), Low 2
  (remaining messages).
- `limit` -1 is sent as 2147483647. `from`/`to` are ms timestamps.
- Partitions: `oneone/<globalId>`, `group/<globalId>`, or `""` for the
  conversation list.
- Zalo Web's default window is 00:00 local time 14 days ago up to
  `Number.MAX_SAFE_INTEGER` (remote config `manual_sync.*.max_time_range_d`
  can change it).

### 2.2 Control events (`act_type: "transfer_sync2"`)

- `transfer_status`, `data.status` (`SyncTransferStatus` in
  `protocol.ts`): 1 Active, 2 Idle, 3 WaitingConfirm, 4 Confirmed,
  5 BypassConfirmed, 6 UserReject, 7 UserCancel, 8 MasterDeviceBusy,
  9 LowStorage, 10 Logout. zalos reports 6/7 as `rejected`, 8 as `busy`,
  9/10 as `failed`.
- `upload_batch`: `err == 0` is success. `batchType` 2 = metadata (always
  processed first, carries the session record), 1 = data. `isLast` closes
  the whole session, not a partition; the session is complete when every
  `idx` up to the last one arrived. Batches are deduplicated by `idx` and
  can arrive out of order. One batch can hold several partitions
  (`scopes[]`).
- `transfer_error`: error codes such as 1107 USER_DONT_CONFIRM,
  1103 MOBILE_BUSY_SYNCING, 1034 CLIENT_NOT_SUPPORT.

### 2.3 Ack (WS cmd 591)

`{data: {syncId, toDevice: 0, reason}}`, sent once for every session whose
590 went out: reason 1 after success, 0 on cancel, reject or timeout, 2 on
failure. cmd 592 `{syncId, toDevice}` (wake up the phone) exists but zalos
does not send it.

### 2.4 Batch files and decryption

`msgUrl` is a signed URL fetched without cookies. The file is repeated
`[u32 little-endian length][chunk]`. Each chunk:

- metadata batch: `zprotoSync2DecryptMetadata(chunk, ikPub, ikPriv, ekPriv)`
  -> `sessionRecord`;
- data batch: `zprotoSync2DecryptMessage(chunk, sessionRecord)` -> zstd ->
  protobuf.

The keys are generated per session in memory and are not tied to the
device's E2EE identity, so zalos can create and use them itself. The
crypto is Zalo's own `libzproto` (Rust, wasm-bindgen) module; zalos loads
it at runtime and never vendors it (see section 4).

### 2.5 Protobuf

```
Sync2.Message.SyncChunk    { 1 platform; 2 partitions[] }
Partition                  { 1 id; 2 messages[] }
Message                    { 1 senderId; 2 clientId u64; 3 msgStatus; 4 msgType;
                             5 timestamp u64; 6 globalId i64; 7 content; 8 meta }
MetaData                   { 1 attachs[]; 2 mentions[]; 3 reference; 4 quote;
                             5 property; 6 ttl }
Sync2.Conversation.SyncChunk     { 1 platform; 2 conversations[] }
Conversation                     { 1 convId (global id); 2 convType (1 OneOne, 2 Group);
                                   3 respondedByMe; 4 lastTs; 5 lastGlobalId; 6 lastClientId }
```

Sender ids, quote owners and mentions are global ids. `msgType` maps to
server message types as in `SYNC_MSG_TYPES` (`convert.ts`); unknown types
(chat info, undo, polls, group events) are dropped, as Zalo Web does.

### 2.6 Id mapping

| From global id | How |
|---|---|
| User -> uid | `GET {profile}/api/gid/decrypt` with `{globalUids: JSON.stringify([...])}`, batches of 100; SDK `api.extras.decryptGroupId` (misnamed: it is for users). Response `{data: {<globalId>: <uid>}}`. |
| Group -> group id | `globalId` field of group info: `getAllGroups()` (`gridVerMap` keys) then `getGroupInfo(ids)` (`gridInfoMap[gid].globalId`), batches of 50. |
| Self | `globalId` of the own profile (`getUserInfo`). |

## 3. Flows zalos runs

**1-1 history** (`sync.phoneHistory`): one session, `type: "message"`,
priority 1, one `oneone/<peer>` query from 0 to the oldest stored message,
limit 500. Repeated calls walk further back. Older than 14 days works.

**Full account** (`sync.phoneAll`), the same order as Zalo Web's
`SyncClient` (`syncConversations` -> ... -> `syncOtherMessages`):

1. One `conversation` session, priority 1, `ussidx` 0, partition `""`,
   14-day window.
2. Map conversation ids (section 2.6); self and unmappable ids are skipped.
3. `message` sessions of at most 30 partitions each, priority 2,
   `ussidx` 1..n, same window. Zalo Web paginates locally afterwards and
   sends no further 590s.

Each session needs its own confirmation on the phone (verified live; the
bundle's `connectTimeout = 0` for later sessions suggested otherwise).
Messages from senders that do not map, and messages with global id 0 (not
yet on Zalo's server), are dropped and counted; Zalo Web keeps the former
with an undefined sender and generates ids for the latter.

## 4. The libzproto WASM pin

`server/src/gateway/sync-wasm.ts` holds the default URL
(`https://chat.zalo.me/libs/libzproto_wasm_bg.<hash>.wasm`) and its sha256.
At first use the server downloads it through the SSRF guard, checks the
hash, and only then instantiates it. `ZALOS_SYNC_WASM_URL` and
`ZALOS_SYNC_WASM_SHA256` override both (set both or neither).

When Zalo ships a new build, the old URL usually keeps working for a while,
then 404s, and phone sync fails with "failed". To move the pin:

1. Find the new file name: download `https://chat.zalo.me/` `index.html`,
   then the `render.<hash>.js` it references, and search the worker
   (`sync-v2-worker.<hash>.js`) for `libzproto_wasm_bg`.
2. Download the `.wasm`, compute `shasum -a 256`.
3. Check the ABI did not change:
   `bun scripts/zalo-research/wasm-interface.ts libzproto.wasm`. The exports
   `wasm.ts` calls (`zprotoEd25519GenerateKeyPair`,
   `zprotoSync2DecryptMetadata`, `zprotoSync2DecryptMessage`, the
   `__wbg_*_free` and `*_plaintext`/`*_sessionRecord` getters) must still
   exist, and every import must be one the shim knows (it refuses unknown
   imports with "unsupported build").
4. Try it on a deployment with the two env vars first, then update the
   defaults and the `syncWasmSource` test.

If the exports changed, re-read the wasm-bindgen glue in the worker (search
for `zprotoSync2DecryptMessage`) and adapt `wasm.ts`. Do not copy the glue
into the repo.

## 5. Re-doing the research

Work in a scratch directory outside the repo; Zalo's bundle and glue code
must never be committed.

1. **Fetch the bundle.** Save `index.html`, `render.<hash>.js` and the
   `default-embed-render*` / `vendors-embed-render*` scripts it lists. List
   the lazy chunks with `python3 scripts/zalo-research/bundle-chunks.py
   render.js > urls.txt` and download them. The sync worker is
   `sync-v2-worker.<hash>.js`; in the 2026-11 build it carried the same hash
   as `render.<hash>.js` and was served from the same static host. That URL
   is not spelled out in the bundle, so if the guess 404s, search the
   render and lazy files for `worker` file names.
2. **Find the code.** Offsets change every build, so search for stable
   strings with `python3 scripts/zalo-research/bundle-context.py FILE REGEX`:

   | Look for | Where | What it gives |
   |---|---|---|
   | `requestSync`, `ussidx`, `tempKey` | worker | Payload shape (section 2.1) |
   | `getQueryCount` | worker | 30-partition chunking (`buildPrepareQuery`) |
   | `access multi database in one request` | worker | One type/priority per request |
   | `connectTimeout`, `alreadyConfirmed` | worker | Confirmation handling |
   | `checkRequestfulfilled`, `metadata_` | worker | Batch ordering, `isLast` |
   | `syncMessage2SVMessage` | worker | Message conversion, group `uidTo` |
   | `deserializeBinaryFromReader` | worker | Protobuf schemas |
   | `transfer_sync2`, `requestSyncMessage`, `ackDeleteSyncSession` | `lazy/2.*.js` | WS commands and control routing |
   | `syncConversations`, `syncOtherMessages`, `createThresholdRange` | `lazy/web-startup.*.js` | Flow order, 14-day window |
   | `manual_sync`, `transfer_batch_size` | `lazy/web-startup.*.js` | Defaults (batch 2000, timeouts) |
   | `gid/decrypt`, `addCacheGlobalIdAndGroupId` | `lazy/2.*.js` | Id mapping |
   | `libzproto_wasm_bg` | worker | WASM file name |

3. **Dump a protobuf schema.** Find the module id that defines
   `proto.Sync2` and run `python3 scripts/zalo-research/bundle-proto-schema.py
   sync-v2-worker.js MODULE_ID`. Compare with section 2.5 and `proto.ts`.
4. **Verify live** (only on the user's own account, with their consent and
   phone in hand, and never with Zalo Web open at the same time: one web
   session per account):
   1. Back up the `zalos-data` volume (compose names it
      `zalos_zalos-data`) and keep the credentials key alongside.
   2. Stop the zalos container; the probe opens its own WS session.
   3. Copy `scripts/zalo-research/full-sync-probe.ts` to the VM (for
      example `~/zalos-probe/`) and run it once in the zalos image, with
      the data volume and the credentials key mounted:

      ```bash
      sudo docker run --rm --user 0 --entrypoint bun \
        -e ZALOS_CREDENTIALS_KEY_FILE=/run/zalos/credentials.key \
        -v /etc/zalos/credentials.key:/run/zalos/credentials.key:ro \
        -v zalos_zalos-data:/var/lib/zalos \
        -v /home/ubuntu/zalos-probe:/opt/zalos/probe:ro \
        zalos:local /opt/zalos/probe/full-sync-probe.ts
      ```

      It reads the stored credentials, runs a conversation session and one
      small message session, and prints only counts, sizes, status codes
      and field names. Remove the copy from the VM afterwards.
   4. Start zalos again and check health.

## 6. Symptoms

| Symptom | Likely cause |
|---|---|
| Every sync ends "failed" right away | WASM URL 404 or hash mismatch after a Zalo release (section 4) |
| "failed" after downloading batches | Protobuf or crypto change; dump the schema, check the ABI |
| Status stays "waiting_confirm", then "timeout" | Nobody confirmed on the phone (180 s per request) |
| "busy" | The phone is already syncing (e.g. Zalo Web or PC) |
| Few conversations or none in a full sync | `gid/decrypt` or group info shape changed (section 2.6) |
| zalos account goes offline during a probe | Zalo Web or a second session took over the WS session |
