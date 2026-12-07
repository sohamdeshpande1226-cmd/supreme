/**
 * AES-256-GCM encryption for social-platform access tokens.
 *
 * SECURITY — this module is server-side only by design:
 *  - it is only ever imported from API route handlers (server code);
 *  - the key comes from TOKEN_ENCRYPTION_KEY, which is deliberately NOT a
 *    NEXT_PUBLIC_* variable, so Next.js never inlines it into a browser
 *    bundle — a client import would see an unconfigured key and fail loudly
 *    instead of leaking anything;
 *  - plaintext tokens never appear in this module's output: encryptToken
 *    returns only the sealed payload, and every error message here is written
 *    without echoing token material.
 *
 * Payload format (stored in social_accounts.access_token, a TEXT column):
 *
 *     v1:<iv-b64>:<auth-tag-b64>:<ciphertext-b64>
 *
 *  - "v1" is the format/version marker; decryptToken rejects anything else
 *    so a future format change can be introduced without ambiguity;
 *  - IV is 12 random bytes per encryption (GCM standard), so encrypting the
 *    same token twice yields different payloads;
 *  - the 16-byte GCM authentication tag is carried in the payload itself and
 *    verified on decrypt — any tampering with IV, tag or ciphertext fails
 *    closed with TokenCryptoError rather than returning bad data.
 *
 * Key requirements: TOKEN_ENCRYPTION_KEY must be a base64 string decoding to
 * exactly 32 bytes (AES-256). There is intentionally no fallback key and no
 * "encrypt with anything available" path — a missing or malformed key is an
 * honest configuration error, never a silent downgrade to plaintext storage.
 */

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/** Thrown for configuration problems and for any decryption failure. */
export class TokenCryptoError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TokenCryptoError";
  }
}

/** Format marker carried at the head of every sealed payload. */
const VERSION = "v1";
const IV_BYTES = 12; // GCM standard nonce size
const TAG_BYTES = 16; // GCM authentication tag size
const KEY_BYTES = 32; // AES-256

function getKey(): Buffer {
  const raw = process.env.TOKEN_ENCRYPTION_KEY?.trim();

  if (!raw) {
    throw new TokenCryptoError(
      "TOKEN_ENCRYPTION_KEY is not configured. Add a base64-encoded 32-byte key to .env.local.",
    );
  }

  const key = Buffer.from(raw, "base64");

  // Buffer.from is lenient with invalid base64, so length is the real check:
  // a wrong-length key can never silently encrypt with a truncated key.
  if (key.length !== KEY_BYTES) {
    throw new TokenCryptoError(
      "TOKEN_ENCRYPTION_KEY must decode to exactly 32 bytes (AES-256).",
    );
  }

  return key;
}

/**
 * Seals a plaintext token into the `v1:<iv>:<tag>:<ciphertext>` payload.
 *
 * The result is safe to store in a TEXT column and to move around as a
 * string — it is not reversible without TOKEN_ENCRYPTION_KEY.
 */
export function encryptToken(plaintext: string): string {
  if (typeof plaintext !== "string" || plaintext.length === 0) {
    throw new TokenCryptoError("Cannot encrypt an empty token.");
  }

  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", getKey(), iv);

  const ciphertext = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();

  return [
    VERSION,
    iv.toString("base64"),
    tag.toString("base64"),
    ciphertext.toString("base64"),
  ].join(":");
}

/**
 * Opens a sealed payload back to the plaintext token.
 *
 * Every failure — unknown version, corrupt structure, wrong key, tampered
 * bytes — throws TokenCryptoError. There is no path that returns partial or
 * unverified data.
 */
export function decryptToken(stored: string): string {
  if (typeof stored !== "string" || stored.length === 0) {
    throw new TokenCryptoError("Missing encrypted token.");
  }

  const parts = stored.split(":");

  if (parts.length !== 4 || parts[0] !== VERSION) {
    throw new TokenCryptoError("Unsupported encrypted token format.");
  }

  const iv = Buffer.from(parts[1]!, "base64");
  const tag = Buffer.from(parts[2]!, "base64");
  const ciphertext = Buffer.from(parts[3]!, "base64");

  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) {
    throw new TokenCryptoError("Corrupt encrypted token.");
  }

  const key = getKey();

  try {
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);

    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString(
      "utf8",
    );
  } catch {
    // Deliberately generic: it must not distinguish "wrong key" from
    // "tampered" to an attacker, and it must never echo token bytes.
    throw new TokenCryptoError(
      "Token decryption failed (wrong key or tampered data).",
    );
  }
}

/** True when a stored value looks like a sealed v1 payload. */
export function isEncryptedToken(value: unknown): value is string {
  if (typeof value !== "string") return false;

  const parts = value.split(":");
  return parts.length === 4 && parts[0] === VERSION;
}
