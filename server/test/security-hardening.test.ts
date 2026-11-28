import { test, expect, describe, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  makeEnv,
  pairDevice,
  controlClient,
  noiseKeypair,
  type TestEnv,
} from "./support/helpers.ts";
import { Client, fromHex } from "./support/client.ts";
import { Store } from "../src/store/db.ts";
import {
  decryptCredentials,
  encryptCredentials,
  isEncryptedCredentials,
  parseCredentialsKey,
} from "../src/store/at-rest-cipher.ts";
import { OaGateway } from "../src/gateway/oa.ts";

const envs: TestEnv[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const e of envs.splice(0)) e.cleanup();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function env(): Promise<TestEnv> {
  const e = await makeEnv();
  envs.push(e);
  return e;
}

async function tryPair(e: TestEnv, pairingId: string, secret: Uint8Array) {
  const kp = noiseKeypair();
  const c = await Client.connect({
    url: `ws://127.0.0.1:${e.port}/v1/pair/${pairingId}`,
    prologue: `zalos/1/pair/${pairingId}`,
    devicePrivate: kp.private,
    serverPublic: fromHex(e.serverPubHex),
    psk: secret,
    waitHandshake: false,
  });
  return await c.closed;
}

describe("pairing tokens and revocation", () => {
  test("revoking a device voids the pairing tokens it issued", async () => {
    const e = await env();
    const owner = await pairDevice(e, { name: "owner", role: "admin" });
    const rogue = await pairDevice(e, { name: "rogue", role: "admin" });
    const rogueCtl = await controlClient(e, rogue);
    const offer = (await rogueCtl.request("pairing.create", { role: "admin" })) as {
      pairingId: string;
      secret: string;
    };
    rogueCtl.close();
    expect(e.server.store.pairingById(offer.pairingId)!.created_by).toBe(rogue.deviceId);

    const ownerCtl = await controlClient(e, owner);
    await ownerCtl.request("devices.revoke", { deviceId: rogue.deviceId });
    ownerCtl.close();

    expect(e.server.store.pairingById(offer.pairingId)).toBeNull();
    expect(
      await tryPair(e, offer.pairingId, new Uint8Array(Buffer.from(offer.secret, "base64"))),
    ).toBe(4001);
  });

  test("a surviving token from a revoked creator cannot complete pairing", () => {
    const store = new Store(mkdtempSync(join(tmpdir(), "zalos-pair-")), {
      credentialsKey: null,
    });
    dirs.push(store.dir);
    const admin = store.createDevice({
      name: "a",
      publicKey: "aa".repeat(32),
      psk: "bb".repeat(32),
      role: "admin",
    });
    store.revokeDevice(admin.id);
    // Simulates a token written after the cleanup ran.
    const token = store.createPairing("admin", undefined, admin.id);
    const device = store.completePairing({
      pairingId: token.id,
      role: "admin",
      publicKey: "cc".repeat(32),
      psk: "dd".repeat(32),
      name: "attacker",
    });
    expect(device).toBeNull();
    store.close();
  });

  test("devices.revoke refuses to remove the last admin", async () => {
    const e = await env();
    const admin = await pairDevice(e, { name: "only-admin", role: "admin" });
    const member = await pairDevice(e, { name: "member" });
    const ctl = await controlClient(e, admin);
    await expect(ctl.request("devices.revoke", { deviceId: admin.deviceId })).rejects.toMatchObject({
      code: "conflict",
    });
    // Revoking a member still works.
    await ctl.request("devices.revoke", { deviceId: member.deviceId });
    ctl.close();
    expect(e.server.store.deviceById(admin.deviceId)!.revoked_at).toBeNull();
  });

  test("pending tokens can be listed and revoked", () => {
    const store = new Store(mkdtempSync(join(tmpdir(), "zalos-pair-")), {
      credentialsKey: null,
    });
    dirs.push(store.dir);
    const a = store.createPairing("member");
    const b = store.createPairing("admin");
    store.createPairing("member", -1000); // expired, not listed
    expect(store.listPendingPairings().map((p) => p.id).sort()).toEqual([a.id, b.id].sort());
    expect(store.deletePendingPairings(a.id)).toBe(1);
    expect(store.listPendingPairings().map((p) => p.id)).toEqual([b.id]);
    expect(store.deletePendingPairings()).toBe(2);
    expect(store.listPendingPairings()).toEqual([]);
    store.close();
  });
});

describe("credentials at rest", () => {
  const key = parseCredentialsKey("11".repeat(32));
  const otherKey = parseCredentialsKey(Buffer.alloc(32, 7).toString("base64"));
  const creds = JSON.stringify({ cookie: "zpw_sek=canary-cookie-4242", imei: "imei-1" });

  function rawCredentials(store: Store, slot: string): string {
    return (
      store.db.query("SELECT credentials_json FROM accounts WHERE slot = ?").get(slot) as {
        credentials_json: string;
      }
    ).credentials_json;
  }

  function newAccount(store: Store) {
    return store.createAccount({
      zaloUid: "u1",
      displayName: "A",
      avatarUrl: "",
      credentialsJson: creds,
    });
  }

  test("credentials are encrypted on disk and plaintext in memory", () => {
    const store = new Store(mkdtempSync(join(tmpdir(), "zalos-cred-")), { credentialsKey: key });
    dirs.push(store.dir);
    const { slot } = newAccount(store);
    const raw = rawCredentials(store, slot);
    expect(isEncryptedCredentials(raw)).toBe(true);
    expect(raw).not.toContain("canary-cookie");
    expect(store.accountBySlot(slot)!.credentials_json).toBe(creds);
    store.updateAccountCredentials(slot, '{"cookie":"next"}');
    expect(isEncryptedCredentials(rawCredentials(store, slot))).toBe(true);
    expect(store.listAccounts()[0]!.credentials_json).toBe('{"cookie":"next"}');
    store.close();
  });

  test("plaintext rows are encrypted when a key is first configured", () => {
    const dir = mkdtempSync(join(tmpdir(), "zalos-cred-"));
    dirs.push(dir);
    const plain = new Store(dir, { credentialsKey: null });
    const { slot } = newAccount(plain);
    expect(rawCredentials(plain, slot)).toBe(creds);
    plain.close();

    const sealed = new Store(dir, { credentialsKey: key });
    expect(isEncryptedCredentials(rawCredentials(sealed, slot))).toBe(true);
    expect(sealed.accountBySlot(slot)!.credentials_json).toBe(creds);
    sealed.close();

    // Without the key, or with the wrong one, reads fail loudly.
    const noKey = new Store(dir, { credentialsKey: null });
    expect(() => noKey.accountBySlot(slot)).toThrow(/ZALOS_CREDENTIALS_KEY_FILE/);
    noKey.close();
    const wrong = new Store(dir, { credentialsKey: otherKey });
    expect(() => wrong.accountBySlot(slot)).toThrow(/cannot decrypt/);
    wrong.close();
  });

  test("a ciphertext is bound to its account slot", () => {
    const sealed = encryptCredentials(key, "slot-a", creds);
    expect(decryptCredentials(key, "slot-a", sealed)).toBe(creds);
    expect(() => decryptCredentials(key, "slot-b", sealed)).toThrow();
  });

  test("malformed keys are rejected", () => {
    expect(() => parseCredentialsKey("abc")).toThrow();
    expect(() => parseCredentialsKey("zz".repeat(32))).toThrow();
  });
});

describe("OA media fetch", () => {
  const token = "oa-token-canary-5151";

  function gateway(fetchImpl: typeof fetch) {
    return new OaGateway(
      {
        appId: "app1",
        appSecret: "secret",
        accessToken: token,
        refreshToken: "rt",
        accessTokenExpiresAt: Date.now() + 3600_000,
      },
      { uid: "", displayName: "", avatarUrl: "" },
      { onCredentials: () => {}, clientConnected: () => false },
      fetchImpl,
    );
  }

  test("the access token is not forwarded to a redirect on another origin", async () => {
    const seen: { url: string; token: string | null }[] = [];
    const fake = (async (input: URL | string, init?: RequestInit) => {
      const url = String(input);
      seen.push({ url, token: new Headers(init?.headers).get("access_token") });
      if (url.startsWith("https://1.1.1.1/")) {
        return new Response(null, { status: 302, headers: { location: "https://8.8.8.8/img" } });
      }
      return new Response("img", { status: 200, headers: { "content-type": "image/png" } });
    }) as unknown as typeof fetch;
    const res = await gateway(fake).fetchMedia("https://1.1.1.1/start");
    expect(new TextDecoder().decode(res.data)).toBe("img");
    expect(seen).toEqual([
      { url: "https://1.1.1.1/start", token },
      { url: "https://8.8.8.8/img", token: null },
    ]);
  });

  test("a redirect to an internal address is refused", async () => {
    const fake = (async () =>
      new Response(null, {
        status: 302,
        headers: { location: "https://127.0.0.1/admin" },
      })) as unknown as typeof fetch;
    await expect(gateway(fake).fetchMedia("https://1.1.1.1/start")).rejects.toMatchObject({
      code: "forbidden",
    });
  });

  test("oversized responses are rejected", async () => {
    const fake = (async () =>
      new Response("x", {
        status: 200,
        headers: { "content-length": String(100 * 1024 * 1024) },
      })) as unknown as typeof fetch;
    await expect(gateway(fake).fetchMedia("https://1.1.1.1/big")).rejects.toThrow(/too large/);
  });
});

describe("upload quota", () => {
  test("half-finished uploads count against the device quota", async () => {
    const { encodeFrame, TYPE_BLOB } = await import("../src/tunnel/framer.ts");
    const e = await makeEnv({ limits: { maxUploadBytesPerDevice: 4096 } });
    envs.push(e);
    const dev = await pairDevice(e, { name: "uploader", role: "admin" });
    const c1 = await controlClient(e, dev);
    const c2 = await controlClient(e, dev);
    const partial = (c: Client) =>
      (c as unknown as { sendPlain(f: Iterable<Uint8Array>): void }).sendPlain([
        encodeFrame(TYPE_BLOB, 0, 1001, new Uint8Array(3000)),
      ]);
    partial(c1);
    await c1.request("manifest.get");
    // The second stream would put the device at 6000 bytes in flight.
    partial(c2);
    expect(await c2.closed).toBe(1013);
    c1.close();
  });
});
