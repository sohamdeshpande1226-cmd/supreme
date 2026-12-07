/**
 * Unit tests for the social token vault (AES-256-GCM sealed payloads).
 *
 * Runs on Node's built-in test runner (no framework, no network) against
 * src/lib/social/tokenCrypto.ts — the module the Facebook OAuth callback
 * uses before any token reaches the database.
 *
 * Focus: round-trip fidelity (including non-ASCII and delimiter characters),
 * per-call IV randomness, the `v1:<iv>:<tag>:<ciphertext>` payload shape,
 * tamper detection across all three sealed parts, wrong-key rejection,
 * unsupported-version rejection, and honest configuration errors when the
 * key is missing or malformed. Error messages are also pinned to never
 * contain token material.
 */

import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";

import {
  TokenCryptoError,
  decryptToken,
  encryptToken,
  isEncryptedToken,
} from "../src/lib/social/tokenCrypto.ts";

/** Two distinct, valid AES-256 keys (base64 of 32 bytes). */
const KEY_A = Buffer.alloc(32, 0x42).toString("base64");
const KEY_B = Buffer.alloc(32, 0x43).toString("base64");

const FB_LIKE_TOKEN = "EAAG9ZApD2xlK3BhZ2UuZmFjZWJvb2suY29tL3Rva2Vu";

/** A token with characters that stress UTF-8 handling and the `:` delimiter. */
const TRICKY_TOKEN = "abc+def/ghi==:line2 with spaces — देवनागरी ✓";

let savedKey: string | undefined;

beforeEach(() => {
  savedKey = process.env.TOKEN_ENCRYPTION_KEY;
  process.env.TOKEN_ENCRYPTION_KEY = KEY_A;
});

afterEach(() => {
  if (savedKey === undefined) {
    delete process.env.TOKEN_ENCRYPTION_KEY;
  } else {
    process.env.TOKEN_ENCRYPTION_KEY = savedKey;
  }
});

test("round-trip: encrypt then decrypt returns the exact original token", () => {
  const sealed = encryptToken(FB_LIKE_TOKEN);

  assert.equal(decryptToken(sealed), FB_LIKE_TOKEN);
});

test("round-trip: non-ASCII and delimiter characters survive unchanged", () => {
  const sealed = encryptToken(TRICKY_TOKEN);

  assert.equal(decryptToken(sealed), TRICKY_TOKEN);
});

test("payload shape: v1 version marker with iv, tag and ciphertext parts", () => {
  const sealed = encryptToken(FB_LIKE_TOKEN);
  const parts = sealed.split(":");

  assert.equal(parts.length, 4);
  assert.equal(parts[0], "v1");
  assert.ok(isEncryptedToken(sealed));
  // The plaintext must never appear anywhere inside the sealed payload.
  assert.ok(!sealed.includes(FB_LIKE_TOKEN));
  // Each part must decode from base64 without throwing.
  for (const part of parts.slice(1)) {
    assert.ok(Buffer.from(part, "base64").length > 0);
  }
});

test("randomness: sealing the same token twice yields different payloads", () => {
  const first = encryptToken(FB_LIKE_TOKEN);
  const second = encryptToken(FB_LIKE_TOKEN);

  assert.notEqual(first, second);
  // …yet both open back to the same plaintext (fresh IV each time).
  assert.equal(decryptToken(first), FB_LIKE_TOKEN);
  assert.equal(decryptToken(second), FB_LIKE_TOKEN);
});

test("tampering: flipping a byte inside the ciphertext fails closed", () => {
  const sealed = encryptToken(FB_LIKE_TOKEN);
  const parts = sealed.split(":");
  const ct = Buffer.from(parts[3]!, "base64");
  ct[0] = ct[0]! ^ 0xff;
  parts[3] = ct.toString("base64");

  assert.throws(
    () => decryptToken(parts.join(":")),
    (error: unknown) =>
      error instanceof TokenCryptoError &&
      error.message.includes("decryption failed"),
  );
});

test("tampering: flipping a byte inside the authentication tag fails closed", () => {
  const sealed = encryptToken(FB_LIKE_TOKEN);
  const parts = sealed.split(":");
  const tag = Buffer.from(parts[2]!, "base64");
  tag[0] = tag[0]! ^ 0xff;
  parts[2] = tag.toString("base64");

  assert.throws(
    () => decryptToken(parts.join(":")),
    (error: unknown) => error instanceof TokenCryptoError,
  );
});

test("tampering: flipping a byte inside the IV fails closed", () => {
  const sealed = encryptToken(FB_LIKE_TOKEN);
  const parts = sealed.split(":");
  const iv = Buffer.from(parts[1]!, "base64");
  iv[0] = iv[0]! ^ 0xff;
  parts[1] = iv.toString("base64");

  assert.throws(
    () => decryptToken(parts.join(":")),
    (error: unknown) => error instanceof TokenCryptoError,
  );
});

test("tampering: error messages never echo token material", () => {
  const sealed = encryptToken(FB_LIKE_TOKEN);

  try {
    const parts = sealed.split(":");
    const ct = Buffer.from(parts[3]!, "base64");
    ct[0] = ct[0]! ^ 0xff;
    parts[3] = ct.toString("base64");
    decryptToken(parts.join(":"));
    assert.fail("expected TokenCryptoError");
  } catch (error) {
    assert.ok(error instanceof TokenCryptoError);
    assert.ok(!error.message.includes(FB_LIKE_TOKEN));
    assert.ok(!error.message.includes(sealed));
  }
});

test("structure: truncated payloads and unknown versions are rejected", () => {
  const sealed = encryptToken(FB_LIKE_TOKEN);

  // Missing parts.
  assert.throws(
    () => decryptToken("v1:only-two"),
    (error: unknown) => error instanceof TokenCryptoError,
  );
  // Wrong version marker — a future/unknown format must not be attempted.
  assert.throws(
    () => decryptToken(sealed.replace(/^v1:/, "v9:")),
    (error: unknown) => error instanceof TokenCryptoError,
  );
  // Not a sealed payload at all (raw token, JSON, empty string).
  assert.throws(
    () => decryptToken(FB_LIKE_TOKEN),
    (error: unknown) => error instanceof TokenCryptoError,
  );
  assert.throws(
    () => decryptToken(""),
    (error: unknown) => error instanceof TokenCryptoError,
  );
  // Structurally valid framing but corrupt (non-base64-length) IV/tag.
  assert.throws(
    () => decryptToken("v1:bm90LWEtZm91cnRlZW4tYnl0ZS1udW1iZXI=:AA==:AA=="),
    (error: unknown) => error instanceof TokenCryptoError,
  );
});

test("wrong key: a different valid key cannot open the payload", () => {
  const sealed = encryptToken(FB_LIKE_TOKEN);

  process.env.TOKEN_ENCRYPTION_KEY = KEY_B;

  assert.throws(
    () => decryptToken(sealed),
    (error: unknown) =>
      error instanceof TokenCryptoError &&
      error.message.includes("wrong key or tampered"),
  );
});

test("configuration: missing key is an honest error, never plaintext", () => {
  delete process.env.TOKEN_ENCRYPTION_KEY;

  assert.throws(
    () => encryptToken(FB_LIKE_TOKEN),
    (error: unknown) =>
      error instanceof TokenCryptoError &&
      error.message.includes("TOKEN_ENCRYPTION_KEY"),
  );

  // Decrypt must fail the same way rather than "trying something".
  assert.throws(
    () => decryptToken("v1:AAAAAAAAAAAAAAAAAAAAAA==:AAAAAAAAAAAAAAAAAAAAAA==:AAAA"),
    (error: unknown) => error instanceof TokenCryptoError,
  );
});

test("configuration: a key of the wrong length is rejected", () => {
  process.env.TOKEN_ENCRYPTION_KEY = Buffer.alloc(16, 1).toString("base64");

  assert.throws(
    () => encryptToken(FB_LIKE_TOKEN),
    (error: unknown) =>
      error instanceof TokenCryptoError &&
      error.message.includes("32 bytes"),
  );
});

test("guard: encrypting an empty token is rejected", () => {
  assert.throws(
    () => encryptToken(""),
    (error: unknown) => error instanceof TokenCryptoError,
  );
});

test("guard: isEncryptedToken recognises only well-formed v1 payloads", () => {
  assert.equal(isEncryptedToken(encryptToken(FB_LIKE_TOKEN)), true);
  assert.equal(isEncryptedToken(FB_LIKE_TOKEN), false);
  assert.equal(isEncryptedToken("v1:not-enough-parts"), false);
  assert.equal(isEncryptedToken(null), false);
  assert.equal(isEncryptedToken(undefined), false);
  assert.equal(isEncryptedToken(42), false);
});
