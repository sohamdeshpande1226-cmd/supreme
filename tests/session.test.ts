/**
 * Tests for the centralized identity module (src/lib/server/session.ts)
 * after the fallback removal (Task 23).
 *
 * The contracts under test are the ones the identity swap rests on:
 *   - resolveUserId() derives identity EXCLUSIVELY from
 *     resolveAuthSession() — the validated Better Auth session — and
 *     returns the session's own user id, or null;
 *   - unauthenticated, expired and invalid/forged sessions all yield
 *     null (fail closed), and a session failure (missing configuration
 *     or missing tables) also yields null — never a fallback identity;
 *   - NO request header is ever trusted as identity (an x-user-id or
 *     Authorization value must not influence the result) — trusting one
 *     would be an auth bypass;
 *   - the module documents authenticated-only identity, stays
 *     server-only (no browser globals, no NEXT_PUBLIC_* secrets) and
 *     imports only the sibling session reader;
 *   - misuse fails loudly (rejected TypeError) instead of silently
 *     minting an identity.
 *
 * Run on Node's built-in test runner - no framework, no network, no DB.
 * Session reads are injected fakes: no test ever touches a database.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { resolveUserId } from "../src/lib/server/session.ts";
import type {
  AuthSessionResult,
  SessionApi,
} from "../src/lib/server/authSession.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** A validated session whose user id must be the ONLY identity ever seen. */
const AUTHENTICATED_SESSION = {
  session: {
    id: "session-id-1",
    token: "opaque-server-token",
    userId: "user-real-1",
    expiresAt: new Date("2030-01-01T00:00:00.000Z"),
    createdAt: new Date("2029-12-01T00:00:00.000Z"),
    updatedAt: new Date("2029-12-01T00:00:00.000Z"),
  },
  user: {
    id: "user-real-1",
    name: "Real User",
    email: "user@example.com",
    emailVerified: true,
    createdAt: new Date("2029-12-01T00:00:00.000Z"),
    updatedAt: new Date("2029-12-01T00:00:00.000Z"),
    image: null,
  },
} satisfies AuthSessionResult;

/**
 * A stand-in for better-auth's session reader that behaves like the real
 * one: only its own valid session cookie yields a session; expired,
 * forged or absent cookies yield null (exactly what the library returns
 * for those cases — expiry and validation are its responsibility and are
 * pinned in tests/auth-session.test.ts).
 */
const sessionReader: SessionApi = {
  async getSession({ headers }) {
    const cookie = headers.get("cookie") ?? "";
    if (cookie.includes("session_token=valid-token")) {
      return AUTHENTICATED_SESSION;
    }
    return null;
  },
};

/* --- authenticated identity ------------------------------------------------ */

test("authenticated: returns the validated session's own user id", async () => {
  const headers = new Headers({
    cookie: "better-auth.session_token=valid-token",
  });

  assert.equal(await resolveUserId(headers, sessionReader), "user-real-1");
  assert.equal(
    await resolveUserId(headers, sessionReader),
    "user-real-1",
    "must be stable across calls",
  );
});

/* --- unauthenticated, expired, invalid ------------------------------------- */

test("unauthenticated: no session cookie yields null (no identity)", async () => {
  assert.equal(await resolveUserId(new Headers(), sessionReader), null);
});

test("expired session yields null (the reader reports no session)", async () => {
  const expired = new Headers({
    cookie: "better-auth.session_token=expired-token",
  });

  assert.equal(await resolveUserId(expired, sessionReader), null);
});

test("invalid or forged session yields null", async () => {
  const forged = new Headers({
    cookie: "better-auth.session_token=forged-garbage",
  });

  assert.equal(await resolveUserId(forged, sessionReader), null);
});

test("client-supplied identity headers never influence the result", async () => {
  // Every spoofable identity channel a client controls — with a VALID
  // session present, the session's id must still win, and without one,
  // none of them may conjure an identity.
  const spoofedWithSession = new Headers({
    cookie: "better-auth.session_token=valid-token",
    "x-user-id": "attacker",
    "x-real-ip": "10.0.0.1",
    authorization: "Bearer attacker-token",
  });
  assert.equal(await resolveUserId(spoofedWithSession, sessionReader), "user-real-1");

  const spoofedAlone = new Headers({
    "x-user-id": "attacker",
    authorization: "Bearer attacker-token",
  });
  assert.equal(await resolveUserId(spoofedAlone, sessionReader), null);
});

/* --- fail closed on configuration / table failures ------------------------- */

test("missing configuration or session tables fail closed to null", async () => {
  // Surfaces every pre-migration reality with one contract: a missing
  // database URL or secret (getAuth throws) and missing session tables
  // both surface as a thrown error inside the session reader.
  const failing: SessionApi = {
    async getSession() {
      throw new Error("DATABASE_URL is not configured");
    },
  };

  assert.equal(await resolveUserId(new Headers(), failing), null);
});

test("headers pass through to the session reader untouched", async () => {
  const headers = new Headers({
    cookie: "better-auth.session_token=valid-token",
  });
  let seen: Headers | null = null;
  const api: SessionApi = {
    async getSession(input) {
      seen = input.headers;
      return null;
    },
  };

  await resolveUserId(headers, api);

  assert.equal(seen, headers, "same reference — no re-interpretation here");
});

/* --- misuse fails loudly ---------------------------------------------------- */

test("resolveUserId rejects a missing or malformed headers reader", async () => {
  await assert.rejects(
    () => resolveUserId(undefined as unknown as Headers),
    TypeError,
  );
  await assert.rejects(
    () => resolveUserId({} as unknown as Headers),
    TypeError,
  );
  await assert.rejects(
    () => resolveUserId({ get: "not-a-function" } as unknown as Headers),
    TypeError,
  );
});

test("resolveUserId works with a real Web Headers object", async () => {
  const headers = new Headers({
    cookie: "better-auth.session_token=valid-token",
    "x-user-id": "attacker",
  });

  assert.equal(await resolveUserId(headers, sessionReader), "user-real-1");
});

/* --- no fallback identity (source scan) ------------------------------------- */

const SOURCE = readFileSync(
  path.join(ROOT, "src", "lib", "server", "session.ts"),
  "utf8",
);

/**
 * Code only: comment lines are excluded so the documentation may name the
 * very things it forbids (e.g. "no NEXT_PUBLIC_* variables") without
 * tripping the scans below, which target real code.
 */
const CODE = SOURCE.split("\n")
  .filter((line) => !/^\s*(\/\*|\*|\/\/)/.test(line))
  .join("\n");

test("no default or shared identity can be produced", () => {
  // The former hardcoded development identity is gone from the module…
  assert.ok(!CODE.includes('"test-user"'), "no dev identity literal");
  assert.ok(!CODE.includes("DEV_USER_ID"), "no dev identity constant");

  // …and no code path can substitute one: only `return null` and the
  // session's own id exist, with no nullish fallback to a default.
  assert.ok(!/\breturn\s+["'`]/.test(CODE), "never returns a string literal");
  assert.ok(!CODE.includes("??"), "no nullish fallback identity");
  assert.ok(CODE.includes("return result.user.id;"), "session id only");
  assert.ok(CODE.includes("return null;"), "null for every failure");
});

test("identity derives exclusively from resolveAuthSession", () => {
  assert.ok(SOURCE.includes("resolveAuthSession"));
  assert.ok(!CODE.includes("headers.get("), "never reads a header itself");
});

test("the module documents authenticated-only identity, fail closed", () => {
  // Requirement: the caveat must stay in the file — a future edit must
  // not quietly reintroduce a fallback or weaken the contract.
  assert.match(SOURCE, /AUTHENTICATED IDENTITY ONLY/);
  assert.match(SOURCE, /FAIL CLOSED/);
  assert.ok(SOURCE.includes("no development, shared or"));
  assert.ok(SOURCE.includes("default user of any kind"));
});

test("the module stays server-only: no browser globals, no NEXT_PUBLIC", () => {
  assert.ok(!CODE.includes("NEXT_PUBLIC"), "never a NEXT_PUBLIC_* value");
  assert.ok(!/\bwindow\./.test(CODE), "no window usage");
  assert.ok(!/\bdocument\./.test(CODE), "no document usage");
  assert.ok(!/\blocalStorage\b/.test(CODE), "no localStorage usage");
});

test("imports only the sibling session reader (framework-free, Node-loadable)", () => {
  const importLines = SOURCE.split("\n").filter((line) =>
    /^\s*import\b/.test(line),
  );

  assert.deepEqual(importLines, [
    'import { resolveAuthSession, type SessionApi } from "./authSession.ts";',
  ]);
});
