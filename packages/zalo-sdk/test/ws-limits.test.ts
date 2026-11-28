import { describe, expect, test } from "bun:test";
import { deflateSync } from "node:zlib";
import { MAX_WS_INFLATED_BYTES, decodeWsPayload } from "../src/core/crypto.ts";
import { ZaloCryptoError } from "../src/core/errors.ts";

describe("WebSocket envelope decompression limits", () => {
  test("a zlib bomb larger than the cap is rejected instead of inflated", () => {
    // ~32 MiB of zeros compresses to a few tens of KiB.
    const bomb = deflateSync(Buffer.alloc(MAX_WS_INFLATED_BYTES * 2));
    expect(bomb.length).toBeLessThan(1024 * 1024);
    expect(() =>
      decodeWsPayload({ encrypt: 1, data: bomb.toString("base64") }),
    ).toThrow(ZaloCryptoError);
  });

  test("a normal compressed envelope still decodes", () => {
    const msg = { cmd: 501, data: { msgs: ["x".repeat(10_000)] } };
    const packed = deflateSync(Buffer.from(JSON.stringify(msg)));
    const decoded = decodeWsPayload<typeof msg>({ encrypt: 1, data: packed.toString("base64") });
    expect(decoded).toEqual(msg);
  });
});
