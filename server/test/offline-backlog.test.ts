import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { ThreadType, type API } from "@zalos/zalo-sdk";
import { ZcaGateway } from "../src/gateway/zca.ts";
import type { Message } from "../src/gateway/types.ts";

type Request = [ThreadType, string | undefined];

type FakeListener = EventEmitter & Record<string, unknown>;

function setup(opts: { pageMax?: number } = {}) {
  const requests: Request[] = [];
  const reactionRequests: ThreadType[] = [];
  const listeners: FakeListener[] = [];
  const makeApi = () => {
    const listener = new EventEmitter() as FakeListener;
    listener.start = () => {};
    listener.stop = () => {};
    listener.requestOldMessages = (type: ThreadType, lastId?: string | null) =>
      requests.push([type, lastId ?? undefined]);
    listener.requestOldReactions = (type: ThreadType) => reactionRequests.push(type);
    listeners.push(listener);
    return {
      listener,
      getOwnId: () => "me",
      getCookie: () => ({ toJSON: () => ({ cookies: [] }) }),
      fetchAccountInfo: async () => ({ profile: { displayName: "Me", avatar: "" } }),
    } as unknown as API;
  };
  const zca = new ZcaGateway(
    { imei: "i", cookie: { cookies: [] }, userAgent: "ua" },
    { uid: "me", displayName: "Me", avatarUrl: "" },
    async () => makeApi(),
  );
  const internals = zca as unknown as { oldPageDelayMs: number; oldPageMax: number };
  internals.oldPageDelayMs = 0;
  if (opts.pageMax !== undefined) internals.oldPageMax = opts.pageMax;
  const history: Message[][] = [];
  zca.on("history", (msgs: Message[]) => history.push(msgs));
  return {
    zca,
    listeners,
    requests,
    reactionRequests,
    history,
  };
}

function raw(id: string, ts: number, type = ThreadType.User) {
  return {
    threadId: type === ThreadType.Group ? "g1" : "u1",
    type,
    isSelf: false,
    data: { msgId: id, cliMsgId: `c${id}`, uidFrom: "u1", ts: String(ts), msgType: "webchat", content: `m${id}` },
  };
}

const tick = () => new Promise((r) => setTimeout(r, 5));

test("the offline backlog is paged with the oldest msgId until a page adds nothing", async () => {
  const { zca, listeners, requests, history } = setup();
  await zca.start();
  listeners[0]!.emit("connected");
  expect(requests).toEqual([
    [ThreadType.User, undefined],
    [ThreadType.Group, undefined],
  ]);

  listeners[0]!.emit("old_messages", [raw("30", 300), raw("20", 200)], ThreadType.User);
  await tick();
  expect(requests.at(-1)).toEqual([ThreadType.User, "20"]);

  listeners[0]!.emit("old_messages", [raw("10", 100)], ThreadType.User);
  await tick();
  expect(requests.at(-1)).toEqual([ThreadType.User, "10"]);

  // A page with only known messages ends the walk.
  listeners[0]!.emit("old_messages", [raw("10", 100)], ThreadType.User);
  await tick();
  expect(requests).toHaveLength(4);
  // Every page still reaches the manager for ingest.
  expect(history.flat().map((m) => m.id)).toEqual(["30", "20", "10", "10"]);

  // Group paging is independent of the user walk.
  listeners[0]!.emit("old_messages", [raw("7", 70, ThreadType.Group)], ThreadType.Group);
  await tick();
  expect(requests.at(-1)).toEqual([ThreadType.Group, "7"]);
  await zca.stop();
});

test("paging stops at the page cap", async () => {
  const { zca, listeners, requests } = setup({ pageMax: 2 });
  await zca.start();
  listeners[0]!.emit("connected");
  listeners[0]!.emit("old_messages", [raw("3", 3)], ThreadType.User);
  await tick();
  listeners[0]!.emit("old_messages", [raw("2", 2)], ThreadType.User);
  await tick();
  const userRequests = requests.filter(([t]) => t === ThreadType.User);
  expect(userRequests).toEqual([
    [ThreadType.User, undefined],
    [ThreadType.User, "3"],
  ]);
  await zca.stop();
});

test("a reconnect asks for the offline backlog and reactions again", async () => {
  const { zca, listeners, requests, reactionRequests } = setup();
  await zca.start();
  listeners[0]!.emit("connected");
  expect(requests).toHaveLength(2);
  expect(reactionRequests).toHaveLength(2);

  // Drop the socket; the gateway reconnects with a fresh api and listener.
  (zca as unknown as { backoffMs: number }).backoffMs = 1;
  listeners[0]!.emit("closed", 1006, "");
  const deadline = Date.now() + 1000;
  while (listeners.length < 2 && Date.now() < deadline) await tick();
  expect(listeners).toHaveLength(2);
  listeners[1]!.emit("connected");
  expect(requests.slice(2)).toEqual([
    [ThreadType.User, undefined],
    [ThreadType.Group, undefined],
  ]);
  expect(reactionRequests).toHaveLength(4);

  // A late batch for the old listener no longer drives paging.
  listeners[0]!.emit("old_messages", [raw("9", 9)], ThreadType.User);
  await tick();
  expect(requests).toHaveLength(4);
  await zca.stop();
});

test("unrequested batches and a stopped gateway issue no further requests", async () => {
  const { zca, listeners, requests } = setup();
  await zca.start();
  // Before "connected" nothing was requested, so a batch starts no walk.
  listeners[0]!.emit("old_messages", [raw("5", 5)], ThreadType.User);
  await tick();
  expect(requests).toEqual([]);

  listeners[0]!.emit("connected");
  (zca as unknown as { oldPageDelayMs: number }).oldPageDelayMs = 20;
  listeners[0]!.emit("old_messages", [raw("4", 4)], ThreadType.User);
  await zca.stop();
  await new Promise((r) => setTimeout(r, 40));
  expect(requests).toHaveLength(2);
});
