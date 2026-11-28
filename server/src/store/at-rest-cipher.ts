// At-rest encryption for account credentials (Zalo session cookies, OA app
// secret and tokens). The key lives outside the data directory, so a copy or
// backup of the data directory alone does not yield usable credentials.
//
// Opt-in: set ZALOS_CREDENTIALS_KEY_FILE to a file holding 32 random bytes
// (64 hex chars or base64). Without it, credentials stay plaintext as before.
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";

const PREFIX = "enc:v1:";
const NONCE_LEN = 12;
const TAG_LEN = 16;

export function isEncryptedCredentials(value: string): boolean {
  return value.startsWith(PREFIX);
}

export function parseCredentialsKey(text: string): Uint8Array {
  const t = text.trim();
  let key: Buffer | null = null;
  if (/^[0-9a-fA-F]{64}$/.test(t)) {
    key = Buffer.from(t, "hex");
  } else {
    const b = Buffer.from(t, "base64");
    if (b.length === 32) key = b;
  }
  if (key === null || key.length !== 32) {
    throw new Error(
      "credentials key must be 32 bytes as 64 hex chars or base64 (e.g. `openssl rand -hex 32`)",
    );
  }
  return new Uint8Array(key);
}

// Reads the key named by ZALOS_CREDENTIALS_KEY_FILE, or returns null when
// the variable is unset. A set-but-unreadable key is a hard error: starting
// without it would silently write new credentials in plaintext.
export function loadCredentialsKey(
  env: NodeJS.ProcessEnv = process.env,
): Uint8Array | null {
  const path = env.ZALOS_CREDENTIALS_KEY_FILE;
  if (path === undefined || path === "") return null;
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    throw new Error(
      `cannot read ZALOS_CREDENTIALS_KEY_FILE (${path}): ${(e as Error).message}`,
    );
  }
  return parseCredentialsKey(text);
}

// AES-256-GCM; the account slot is bound as associated data so a ciphertext
// cannot be moved to another account row.
export function encryptCredentials(
  key: Uint8Array,
  slot: string,
  plaintext: string,
): string {
  if (plaintext === "") return "";
  const nonce = randomBytes(NONCE_LEN);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from(slot, "utf8"));
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return PREFIX + Buffer.concat([nonce, ct, tag]).toString("base64");
}

export function decryptCredentials(
  key: Uint8Array | null,
  slot: string,
  stored: string,
): string {
  if (!isEncryptedCredentials(stored)) return stored;
  if (key === null) {
    throw new Error(
      `account ${slot} has encrypted credentials but ZALOS_CREDENTIALS_KEY_FILE is not set`,
    );
  }
  const raw = Buffer.from(stored.slice(PREFIX.length), "base64");
  if (raw.length < NONCE_LEN + TAG_LEN) {
    throw new Error(`account ${slot}: encrypted credentials are truncated`);
  }
  const nonce = raw.subarray(0, NONCE_LEN);
  const tag = raw.subarray(raw.length - TAG_LEN);
  const ct = raw.subarray(NONCE_LEN, raw.length - TAG_LEN);
  const decipher = createDecipheriv("aes-256-gcm", key, nonce);
  decipher.setAAD(Buffer.from(slot, "utf8"));
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
  } catch {
    throw new Error(
      `account ${slot}: cannot decrypt credentials (wrong ZALOS_CREDENTIALS_KEY_FILE?)`,
    );
  }
}
