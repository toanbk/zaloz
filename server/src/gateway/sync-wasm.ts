// Loads Zalo's `libzproto` WebAssembly module for phone history sync.
// The binary belongs to Zalo and is not vendored: it is fetched from
// Zalo Web's public assets on first use, through the SSRF guard, and must
// match a pinned sha256 before it is instantiated.

import { createHash } from "node:crypto";
import { loadSyncCrypto, type SyncCrypto } from "@zalos/zalo-sdk";
import { RpcError } from "../tunnel/rpc.ts";
import { fetchGuardedBytes } from "../media.ts";

export const DEFAULT_SYNC_WASM_URL =
  "https://chat.zalo.me/libs/libzproto_wasm_bg.5ea0fb2c9af4a45bc7882b71307b6f83.wasm";
export const DEFAULT_SYNC_WASM_SHA256 =
  "398a2016ede72d1e604a6ac13bc7c62f2c44a43f0c1d7b996e968427380fc739";
const MAX_WASM_BYTES = 4 * 1024 * 1024;

export type SyncWasmSource = { url: string; sha256: string };

// ZALOS_SYNC_WASM_URL and ZALOS_SYNC_WASM_SHA256 replace the pin together
// (for a new Zalo build); one without the other is a configuration error.
export function syncWasmSource(
  env: Record<string, string | undefined> = process.env,
): SyncWasmSource {
  const url = env.ZALOS_SYNC_WASM_URL?.trim() ?? "";
  const sha = env.ZALOS_SYNC_WASM_SHA256?.trim().toLowerCase() ?? "";
  if (url === "" && sha === "") {
    return { url: DEFAULT_SYNC_WASM_URL, sha256: DEFAULT_SYNC_WASM_SHA256 };
  }
  if (url === "" || !/^[0-9a-f]{64}$/.test(sha)) {
    throw new RpcError(
      "error",
      "ZALOS_SYNC_WASM_URL and ZALOS_SYNC_WASM_SHA256 (64 hex) must be set together",
    );
  }
  return { url, sha256: sha };
}

export type FetchBytes = (url: string) => Promise<Uint8Array>;

const guardedFetch: FetchBytes = async (url) =>
  (await fetchGuardedBytes(url, () => ({}), MAX_WASM_BYTES)).data;

export async function loadVerifiedSyncCrypto(
  source: SyncWasmSource,
  fetchBytes: FetchBytes = guardedFetch,
): Promise<SyncCrypto> {
  const bytes = await fetchBytes(source.url);
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (digest !== source.sha256) {
    throw new RpcError("error", "sync module hash mismatch");
  }
  return loadSyncCrypto(bytes);
}

// One module per process; a failed load is retried on the next sync.
let cached: Promise<SyncCrypto> | null = null;

export function sharedSyncCrypto(): Promise<SyncCrypto> {
  if (cached === null) {
    const p = (async () => loadVerifiedSyncCrypto(syncWasmSource()))();
    cached = p;
    p.catch(() => {
      if (cached === p) cached = null;
    });
  }
  return cached;
}
