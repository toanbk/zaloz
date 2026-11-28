// Calls into Zalo's `libzproto` WebAssembly module, which holds the
// cipher used by phone -> web history sync. The module is Zalo's binary:
// callers fetch it at runtime and verify its hash (it is never vendored),
// then hand the bytes to `loadSyncCrypto`. No cryptography happens here;
// this file is only the wasm-bindgen calling convention (heap table for
// JS values, malloc/free exports, return-pointer results).

export interface SyncKeyPair {
  publicKey: Uint8Array;
  privateKey: Uint8Array;
}

export interface SyncCrypto {
  generateKeyPair(): SyncKeyPair;
  // Web side: the metadata batch carries the session record that unlocks
  // the message batches.
  decryptMetadata(
    ciphertext: Uint8Array,
    ikPublic: Uint8Array,
    ikPrivate: Uint8Array,
    ekPrivate: Uint8Array,
  ): { plaintext: Uint8Array; sessionRecord: Uint8Array };
  decryptMessage(ciphertext: Uint8Array, sessionRecord: Uint8Array): Uint8Array;
  // Phone side, used by round-trip tests.
  createMetadataCipher(
    plaintext: Uint8Array,
    senderIkPublic: Uint8Array,
    senderIkPrivate: Uint8Array,
    receiverIkPublic: Uint8Array,
    receiverEkPublic: Uint8Array,
  ): { ciphertext: Uint8Array; sessionRecord: Uint8Array };
  encryptMessage(plaintext: Uint8Array, sessionRecord: Uint8Array): Uint8Array;
}

export class SyncCryptoError extends Error {
  constructor(readonly code: number) {
    super(`libzproto error ${code}`);
    this.name = "SyncCryptoError";
  }
}

type WasmFn = (...args: number[]) => number;
type Exports = Record<string, WasmFn> & { memory: WebAssembly.Memory };

// The module's minified support exports, in wasm-bindgen order.
const EXN_STORE = "__wbindgen_export_0";
const FREE = "__wbindgen_export_1";
const MALLOC = "__wbindgen_export_2";

export async function loadSyncCrypto(bytes: Uint8Array | ArrayBuffer): Promise<SyncCrypto> {
  const module = await WebAssembly.compile(bytes as BufferSource);

  // wasm-bindgen heap: slots 0..127 reserved, then the four constants;
  // freed slots form a linked free list through `next`.
  const heap: unknown[] = new Array(128).fill(undefined);
  heap.push(undefined, null, true, false);
  let next = heap.length;
  const add = (v: unknown): number => {
    if (next === heap.length) heap.push(heap.length + 1);
    const idx = next;
    next = heap[idx] as number;
    heap[idx] = v;
    return idx;
  };
  const get = (idx: number): unknown => heap[idx];
  const take = (idx: number): unknown => {
    const v = heap[idx];
    if (idx >= 132) {
      heap[idx] = next;
      next = idx;
    }
    return v;
  };

  let ex: Exports | undefined;
  const exp = (): Exports => {
    if (ex === undefined) throw new Error("libzproto not initialised");
    return ex;
  };
  let u8: Uint8Array | null = null;
  const mem8 = (): Uint8Array => {
    if (u8 === null || u8.byteLength === 0) u8 = new Uint8Array(exp().memory.buffer);
    return u8;
  };
  let dv: DataView | null = null;
  const memView = (): DataView => {
    if (dv === null || dv.buffer !== exp().memory.buffer) dv = new DataView(exp().memory.buffer);
    return dv;
  };
  const dec = new TextDecoder("utf-8", { ignoreBOM: true, fatal: true });
  const enc = new TextEncoder();
  const readStr = (ptr: number, len: number): string =>
    dec.decode(mem8().subarray(ptr >>> 0, (ptr >>> 0) + len));
  const writeStr = (s: string): [number, number] => {
    const b = enc.encode(s);
    const ptr = exp()[MALLOC]!(b.length, 1) >>> 0;
    mem8().set(b, ptr);
    return [ptr, b.length];
  };
  const pass = (a: Uint8Array): [number, number] => {
    const ptr = exp()[MALLOC]!(a.length, 1) >>> 0;
    mem8().set(a, ptr);
    return [ptr, a.length];
  };
  // Runs an import body; a JS exception is stored for the module to rethrow.
  const guard =
    (f: (...a: number[]) => unknown) =>
    (...a: number[]): unknown => {
      try {
        return f(...a);
      } catch (e) {
        exp()[EXN_STORE]!(add(e));
        return undefined;
      }
    };
  const obj = (i: number) => get(i) as Record<string, unknown>;

  // Imports by name. The suffix is a hash of the binding signature, so the
  // names are fixed for the pinned build.
  const imports: Record<string, (...a: number[]) => unknown> = {
    __wbindgen_object_drop_ref: (i) => void take(i),
    __wbindgen_object_clone_ref: (i) => add(get(i)),
    __wbindgen_string_new: (p, l) => add(readStr(p, l)),
    __wbindgen_number_new: (n) => add(n),
    __wbindgen_memory: () => add(exp().memory),
    __wbindgen_throw: (p, l) => {
      throw new Error(readStr(p, l));
    },
    __wbindgen_is_object: (i) => typeof get(i) === "object" && get(i) !== null,
    __wbindgen_is_string: (i) => typeof get(i) === "string",
    __wbindgen_is_function: (i) => typeof get(i) === "function",
    __wbindgen_is_undefined: (i) => get(i) === undefined,
    __wbg_new_78feb108b6472713: () => add([]),
    __wbg_new_405e22f390576ce2: () => add({}),
    __wbg_new_8a6f238a6ece86ea: () => add(new Error()),
    __wbg_new_a12002a7f91c75be: (i) => add(new Uint8Array(get(i) as ArrayBuffer)),
    __wbg_newwithlength_a381634e90c276d4: (n) => add(new Uint8Array(n >>> 0)),
    __wbg_newwithbyteoffsetandlength_d97e637ebe145a9a: (i, off, len) =>
      add(new Uint8Array(get(i) as ArrayBuffer, off >>> 0, len >>> 0)),
    __wbg_buffer_609cc3eee51ed158: (i) => add((get(i) as { buffer: ArrayBuffer }).buffer),
    __wbg_subarray_aa9065fa9dc5df96: (i, s, e) =>
      add((get(i) as Uint8Array).subarray(s >>> 0, e >>> 0)),
    __wbg_set_65595bdd868b3009: (i, src, off) =>
      void (get(i) as Uint8Array).set(get(src) as Uint8Array, off >>> 0),
    __wbg_set_3f1d0b984ed272ed: (i, k, v) => {
      obj(i)[take(k) as string] = take(v);
    },
    __wbg_push_737cfc8c1432c2c6: (i, v) => (get(i) as unknown[]).push(get(v)),
    __wbg_apply_36be6a55257c99bf: guard((f, t, args) =>
      add((get(f) as (...a: unknown[]) => unknown).apply(get(t), get(args) as unknown[])),
    ),
    __wbg_call_672a4d21634d4a24: guard((f, t) =>
      add((get(f) as (this: unknown) => unknown).call(get(t))),
    ),
    __wbg_call_7cccdd69e0791ae2: guard((f, t, a) =>
      add((get(f) as (this: unknown, a: unknown) => unknown).call(get(t), get(a))),
    ),
    __wbg_newnoargs_105ed471475aaf50: () => {
      // Only reached when no global object is found; never evaluate code.
      throw new Error("libzproto: dynamic code is not supported");
    },
    __wbg_stack_0ed75d68575b0f3c: (ret, i) => {
      const [p, l] = writeStr(String((get(i) as Error).stack ?? ""));
      memView().setInt32(ret + 4, l, true);
      memView().setInt32(ret, p, true);
    },
    __wbg_error_7534b8e9a36f1ab4: (p, l) => {
      // Rust panic text; free it without printing (it may carry inputs).
      exp()[FREE]!(p, l, 1);
    },
    __wbg_static_accessor_GLOBAL_88a902d13a557d07: () => add(globalThis),
    __wbg_static_accessor_GLOBAL_THIS_56578be7e9f832b0: () => add(globalThis),
    __wbg_static_accessor_SELF_37c5d418e4bf5819: () => 0,
    __wbg_static_accessor_WINDOW_5de37043a91a9c40: () => 0,
    // Randomness: present the runtime as a browser so the module uses
    // `crypto.getRandomValues` instead of `require("crypto")`.
    __wbg_crypto_ed58b8e10a292839: (i) => add(obj(i).crypto),
    __wbg_msCrypto_0a36e2ec3a343d26: () => add(undefined),
    __wbg_process_5c1d670bc53614b8: () => add(undefined),
    __wbg_versions_c71aa1626a93e0a1: (i) => add(obj(i).versions),
    __wbg_node_02999533c4ea02e3: (i) => add(obj(i).node),
    __wbg_require_79b1e9274cde3c87: guard(() => {
      throw new Error("libzproto: require is not available");
    }),
    __wbg_getRandomValues_bcb4912f16000dc4: guard((c, buf) => {
      (get(c) as Crypto).getRandomValues(get(buf) as Uint8Array);
    }),
    __wbg_randomFillSync_ab2cfe79ebbf2740: guard(() => {
      throw new Error("libzproto: randomFillSync is not available");
    }),
  };

  const wanted = WebAssembly.Module.imports(module);
  const missing = wanted.filter((i) => i.module !== "wbg" || !(i.name in imports));
  if (missing.length > 0) {
    throw new Error(`libzproto: unsupported build (${missing.length} unknown imports)`);
  }
  const instance = await WebAssembly.instantiate(module, { wbg: imports });
  ex = instance.exports as unknown as Exports;

  // Calls `f(retptr, ...args)` returning [value, errorIdx, isError] words.
  const withRet = <T>(f: string, args: number[], words: 3 | 4, read: (w: number[]) => T): T => {
    const e = exp();
    const ret = e.__wbindgen_add_to_stack_pointer!(-16);
    try {
      e[f]!(ret, ...args);
      const w = [0, 4, 8, 12].slice(0, words).map((o) => memView().getInt32(ret + o, true));
      if (w[words - 1] !== 0) {
        // The module throws `{code, message}`; keep only the numeric code.
        const err = take(w[words - 2]!) as { code?: unknown } | null;
        throw new SyncCryptoError(typeof err?.code === "number" ? err.code : -1);
      }
      return read(w);
    } finally {
      e.__wbindgen_add_to_stack_pointer!(16);
    }
  };
  const bytesFrom = (getter: string, ptr: number): Uint8Array =>
    (take(exp()[getter]!(ptr)) as Uint8Array).slice();
  const free = (fn: string, ptr: number) => exp()[fn]!(ptr, 0);
  const args = (...arrays: Uint8Array[]): number[] => arrays.flatMap((a) => pass(a));

  return {
    generateKeyPair() {
      const ptr = withRet("zprotoEd25519GenerateKeyPair", [], 3, (w) => w[0]! >>> 0);
      try {
        return {
          publicKey: bytesFrom("zprotoed25519keypair_publicKey", ptr),
          privateKey: bytesFrom("zprotoed25519keypair_privateKey", ptr),
        };
      } finally {
        free("__wbg_zprotoed25519keypair_free", ptr);
      }
    },
    decryptMetadata(ct, ikPub, ikPriv, ekPriv) {
      const ptr = withRet(
        "zprotoSync2DecryptMetadata",
        [...args(ct, ikPub, ikPriv, ekPriv), 0, 0],
        3,
        (w) => w[0]! >>> 0,
      );
      try {
        return {
          plaintext: bytesFrom("zprotosyncmetadatadecrypted_plaintext", ptr),
          sessionRecord: bytesFrom("zprotosyncmetadatadecrypted_sessionRecord", ptr),
        };
      } finally {
        free("__wbg_zprotosyncmetadatadecrypted_free", ptr);
      }
    },
    decryptMessage(ct, record) {
      const ptr = withRet("zprotoSync2DecryptMessage", args(ct, record), 3, (w) => w[0]! >>> 0);
      try {
        return bytesFrom("zprotosyncmessagedecrypted_plaintext", ptr);
      } finally {
        free("__wbg_zprotosyncmessagedecrypted_free", ptr);
      }
    },
    createMetadataCipher(plain, sIkPub, sIkPriv, rIkPub, rEkPub) {
      const ptr = withRet(
        "zprotoSync2CreateMetadataCipher",
        [...args(plain, sIkPub, sIkPriv, rIkPub, rEkPub), 0, 0],
        3,
        (w) => w[0]! >>> 0,
      );
      try {
        return {
          ciphertext: bytesFrom("zprotosyncmetadataencrypted_ciphertext", ptr),
          sessionRecord: bytesFrom("zprotosyncmetadataencrypted_sessionRecord", ptr),
        };
      } finally {
        free("__wbg_zprotosyncmetadataencrypted_free", ptr);
      }
    },
    encryptMessage(plain, record) {
      const ptr = withRet("zprotoSync2EncryptMessage", args(plain, record), 3, (w) => w[0]! >>> 0);
      try {
        return bytesFrom("zprotosyncmessageencrypted_ciphertext", ptr);
      } finally {
        free("__wbg_zprotosyncmessageencrypted_free", ptr);
      }
    },
  };
}
