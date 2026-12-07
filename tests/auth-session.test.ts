/**
 * Tests for session configuration and the server-side session reader
 * (Task 21).
 *
 * Contracts under test:
 *   - session policy is pinned via better-auth's supported `session`
 *     options: 7-day expiry, server-side refresh once per day;
 *   - cookie security is pinned: Secure in production (useSecureCookies),
 *     HttpOnly + SameSite=Lax explicitly in every environment, and the
 *     installed library's own defaults agree with the pin;
 *   - CSRF and trusted-origin protections stay enabled (the disable
 *     flags are never set);
 *   - no JWT: sessions stay database-backed, nothing adds a plugin, and
 *     the documented decision is backed by the session table in the
 *     migration proposal;
 *   - resolveAuthSession() returns null for unauthenticated requests and
 *     fails closed to null on initialization/validation errors — no
 *     session, no user identity, no fallback;
 *   - the helper passes headers through untouched, never interprets
 *     identity-bearing inputs itself, and stays separate from the
 *     scheduler identity module;
 *   - no scheduler route calls the helper directly: scheduler identity
 *     flows through resolveUserId (Task 23), which delegates to it.
 *
 * Run on Node's built-in test runner — no framework, no network, no DB.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  SESSION_EXPIRES_IN,
  SESSION_UPDATE_AGE,
  buildAuthOptions,
} from "../src/lib/server/authConfig.ts";
import {
  resolveAuthSession,
  type SessionApi,
} from "../src/lib/server/authSession.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

function read(relativePath: string): string {
  return readFileSync(path.join(ROOT, relativePath), "utf8");
}

const PROD_ENV = {
  NODE_ENV: "production",
  BETTER_AUTH_SECRET: "s".repeat(48),
  BETTER_AUTH_URL: "https://app.example.com",
  ALLOWED_ORIGINS: "https://app.example.com",
};

const DEV_ENV = { NODE_ENV: "development" };

/* --- session policy --------------------------------------------------------- */

test("session policy: 7-day expiry and daily refresh are pinned explicitly", () => {
  assert.equal(SESSION_EXPIRES_IN, 60 * 60 * 24 * 7);
  assert.equal(SESSION_UPDATE_AGE, 60 * 60 * 24);
  assert.ok(SESSION_UPDATE_AGE > 0);
  assert.ok(SESSION_UPDATE_AGE <= SESSION_EXPIRES_IN);

  for (const env of [PROD_ENV, DEV_ENV]) {
    const options = buildAuthOptions(env);

    assert.equal(options.session?.expiresIn, SESSION_EXPIRES_IN);
    assert.equal(options.session?.updateAge, SESSION_UPDATE_AGE);
  }
});

/* --- cookie security -------------------------------------------------------- */

test("cookie security: Secure in production, HttpOnly + SameSite=Lax pinned", () => {
  const prod = buildAuthOptions(PROD_ENV);
  const dev = buildAuthOptions(DEV_ENV);

  // Secure flag (+ __Secure- cookie-name prefix) only in production.
  assert.equal(prod.advanced?.useSecureCookies, true);
  assert.equal(dev.advanced?.useSecureCookies, false);

  // Explicit attributes in every environment, independent of defaults.
  for (const options of [prod, dev]) {
    const attrs = options.advanced?.defaultCookieAttributes;
    assert.equal(attrs?.httpOnly, true);
    assert.equal(attrs?.sameSite, "lax");
  }

  // The installed library's own defaults agree with our pin, so the two
  // layers cannot silently drift to different values.
  const cookieSource = read("node_modules/better-auth/dist/cookies/index.mjs");
  assert.ok(cookieSource.includes('sameSite: "lax"'));
  assert.ok(cookieSource.includes("httpOnly: true"));
});

test("CSRF and trusted-origin protections stay enabled", () => {
  for (const env of [PROD_ENV, DEV_ENV]) {
    const options = buildAuthOptions(env);

    // better-auth's origin / Fetch-Metadata checks default to ON; this
    // configuration must never flip them off.
    assert.equal(options.advanced?.disableCSRFCheck, undefined);
    assert.equal(options.advanced?.disableOriginCheck, undefined);
    assert.ok((options.trustedOrigins ?? []).length > 0);
  }
});

/* --- no JWT: database-backed sessions --------------------------------------- */

test("no JWT: sessions stay database-backed and nothing adds a plugin", () => {
  // Decision documented in authSession.ts: one database, one server, no
  // edge reads — stateless tokens would add signing code and a revocation
  // problem with no demonstrated requirement.
  const options = buildAuthOptions(PROD_ENV);
  assert.equal(options.plugins, undefined);

  const pkg = JSON.parse(read("package.json")) as {
    dependencies: Record<string, string>;
  };
  assert.ok(
    !Object.keys(pkg.dependencies).some((name) => name.includes("jwt")),
    "no JWT dependency may be added",
  );

  // The config must not grow a jwt section.
  assert.ok(
    !/jwt\s*:/i.test(read("src/lib/server/authConfig.ts")),
    "no jwt option may appear in the auth config",
  );

  // Token storage is the session table from the migration proposal —
  // database-backed by design.
  assert.ok(
    read("docs/better-auth-migration-proposal.md").includes(
      'CREATE TABLE IF NOT EXISTS "session"',
    ),
  );
});

/* --- unauthenticated + fail closed ------------------------------------------- */

test("unauthenticated request: no session and no user identity", async () => {
  const noSession: SessionApi = { getSession: async () => null };

  const result = await resolveAuthSession(new Headers(), noSession);

  assert.equal(result, null);
});

test("initialization or validation failure fails closed to null", async () => {
  // Simulates every pre-migration reality with one contract: a missing
  // database URL or secret (getAuth throws), missing session tables, or
  // an expired/forged cookie all surface as a thrown error here.
  const failing: SessionApi = {
    getSession: async () => {
      throw new Error("DATABASE_URL is not configured");
    },
  };

  const result = await resolveAuthSession(new Headers(), failing);

  assert.equal(result, null);
});

test("headers pass through untouched; no identity is read from the request", () => {
  const source = read("src/lib/server/authSession.ts");

  // Official better-auth API only.
  assert.ok(source.includes("getSession"));

  // The helper must never interpret identity-bearing inputs itself.
  for (const forbidden of [
    "x-user-id",
    "authorization",
    "searchParams",
    ".cookie",
    "DEV_USER_ID",
    "test-user",
    "NEXT_PUBLIC",
  ]) {
    assert.ok(!source.includes(forbidden), `must not reference ${forbidden}`);
  }

  // No import link to the scheduler identity module (separation of
  // session retrieval from scheduler identity migration).
  assert.ok(!source.includes('from "./session'));
});

test("no scheduler route calls resolveAuthSession directly (separation)", () => {
  const routes = [
    "src/app/api/scheduled-posts/route.ts",
    "src/app/api/scheduled-posts/[id]/route.ts",
    "src/app/api/social-accounts/route.ts",
    "src/app/api/publish-logs/route.ts",
  ];

  for (const file of routes) {
    assert.ok(
      !read(file).includes("resolveAuthSession"),
      `${file}: identity flows through resolveUserId, not a direct session call`,
    );
  }
});
