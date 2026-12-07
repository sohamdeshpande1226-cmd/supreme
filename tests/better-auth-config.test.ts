/**
 * Tests for the Better Auth initial setup (Task 20).
 *
 * Contracts under test:
 *   - buildAuthOptions() is pure and injectable (no process.env reads) and
 *     pins the security posture: production requires a real secret (we ship
 *     no fallback), secure cookies in production, trusted origins come from
 *     the scheduler guard's ALLOWED_ORIGINS with loopback only in dev,
 *     init-time schema validation is off so initialization never touches the
 *     database, login providers are NOT enabled, telemetry is pinned off and
 *     better-auth's own rate limiter is on;
 *   - the runtime wiring stays lazy (no top-level betterAuth() call) and
 *     fails closed without DATABASE_URL — no database is ever opened here;
 *   - the catch-all route exists next to the untouched Facebook routes and
 *     answers an honest 503 when auth is not configured;
 *   - no new auth file carries the development identity, NEXT_PUBLIC_
 *     values, or a hardcoded secret;
 *   - better-auth is a declared dependency and .env.local.example documents
 *     the new env var NAMES (never values).
 *
 * Run on Node's built-in test runner — no framework, no network, no DB.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  AUTH_RATE_LIMIT,
  DEFAULT_BASE_URL,
  buildAuthOptions,
  buildTrustedOrigins,
} from "../src/lib/server/authConfig.ts";
import { getAuth } from "../src/lib/server/auth.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

function read(relativePath: string): string {
  return readFileSync(path.join(ROOT, relativePath), "utf8");
}

const PROD_ENV = {
  NODE_ENV: "production",
  BETTER_AUTH_SECRET: "s".repeat(48),
  BETTER_AUTH_URL: "https://app.example.com",
  ALLOWED_ORIGINS: "https://app.example.com, https://admin.example.com",
};

const DEV_ENV = { NODE_ENV: "development" };

/* --- option builder: security posture ------------------------------------- */

test("production: secure cookies, operator origins only, explicit secret", () => {
  const options = buildAuthOptions(PROD_ENV);
  const origins = buildTrustedOrigins(PROD_ENV);

  assert.equal(options.advanced?.useSecureCookies, true);
  assert.ok(Array.isArray(options.trustedOrigins), "options must carry trusted origins");
  assert.deepEqual(origins, [
    "https://app.example.com",
    "https://admin.example.com",
  ]);
  assert.equal(options.baseURL, "https://app.example.com");
  assert.equal(options.secret, "s".repeat(48));
  // Production must never fall back to loopback origins.
  assert.ok(
    origins.every(
      (origin) => !origin.includes("localhost") && !origin.includes("127.0.0.1"),
    ),
  );
});

test("development: loopback patterns allowed, no secret, default baseURL", () => {
  const options = buildAuthOptions(DEV_ENV);
  const origins = buildTrustedOrigins(DEV_ENV);

  assert.equal(options.advanced?.useSecureCookies, false);
  assert.equal(options.baseURL, DEFAULT_BASE_URL);
  // We never ship a fallback secret — better-auth's dev-only default is its
  // own concern, and production init fails closed without this env var.
  assert.equal(options.secret, undefined);

  assert.ok(origins.includes("http://localhost:*"), "localhost any port");
  assert.ok(origins.includes("http://127.0.0.1:*"), "127.0.0.1 any port");
});

test("trusted origins: configured origins are kept in dev too", () => {
  const origins = buildTrustedOrigins({
    NODE_ENV: "development",
    ALLOWED_ORIGINS: "https://app.example.com",
  });

  assert.ok(origins.includes("https://app.example.com"));
  assert.ok(origins.includes("http://localhost:*"));
});

test("schema validation is disabled so initialization never touches the DB", () => {
  for (const env of [PROD_ENV, DEV_ENV]) {
    assert.equal(buildAuthOptions(env).advanced?.database?.validateSchema, false);
  }
});

test("login is not enabled by default: no password login, no social providers without credentials, no plugins", () => {
  const options = buildAuthOptions(PROD_ENV);

  assert.equal(options.emailAndPassword?.enabled, false);
  assert.equal(options.socialProviders, undefined);
  assert.equal(options.plugins, undefined);
});

test("telemetry is pinned off and better-auth's rate limiter is on", () => {
  const options = buildAuthOptions(PROD_ENV);

  assert.equal(options.telemetry?.enabled, false);
  assert.equal(options.rateLimit?.enabled, true);
  assert.equal(options.rateLimit?.window, AUTH_RATE_LIMIT.window);
  assert.equal(options.rateLimit?.max, AUTH_RATE_LIMIT.max);
});

test("authConfig is pure: no process.env reads, env is injected", () => {
  const source = read("src/lib/server/authConfig.ts");

  assert.ok(!source.includes("process.env"), "builder must take env as input");
});

/* --- runtime wiring: lazy + fail closed ----------------------------------- */

test("getAuth fails closed without DATABASE_URL and opens nothing", () => {
  // Explicit empty env: deterministic regardless of the shell environment.
  // The throw happens BEFORE any pool or better-auth construction.
  assert.throws(() => getAuth({}), /DATABASE_URL is not configured/);
});

test("auth wiring stays lazy: no top-level betterAuth() call", () => {
  const source = read("src/lib/server/auth.ts");

  assert.ok(source.includes("export function getAuth"), "factory must be exported");
  assert.ok(
    !/^const \w+ = betterAuth\(/m.test(source),
    "betterAuth() must not run at module scope (next build is production-mode)",
  );
  assert.ok(source.includes("new Pool("), "pool comes from the existing Neon driver");
});

/* --- route handler --------------------------------------------------------- */

test("catch-all auth route exists and wires toNextJsHandler lazily", () => {
  const source = read("src/app/api/auth/[...all]/route.ts");

  assert.ok(source.includes("toNextJsHandler"));
  assert.ok(source.includes("getAuth()"));
  assert.ok(/export async function GET\(/.test(source));
  assert.ok(/export async function POST\(/.test(source));
  // Honest failure instead of a stack trace when secrets are missing.
  assert.ok(source.includes("503"));
  assert.ok(source.includes("Authentication is not configured"));
});

test("Facebook platform routes remain in place next to the catch-all", () => {
  // Static routes keep precedence over the catch-all; Task 20 must not
  // have moved or overwritten them.
  assert.ok(read("src/app/api/auth/facebook/route.ts").length > 0);
  assert.ok(read("src/app/api/auth/facebook/callback/route.ts").length > 0);
});

/* --- hygiene: no identity fallback, no secrets in the client --------------- */

const NEW_AUTH_FILES = [
  "src/lib/server/authConfig.ts",
  "src/lib/server/auth.ts",
  "src/lib/server/authActions.ts",
  "src/lib/server/authSession.ts",
  "src/app/api/auth/[...all]/route.ts",
  "src/lib/auth-client.ts",
];

test("no new auth file carries the dev identity or client-visible secrets", () => {
  for (const file of NEW_AUTH_FILES) {
    const source = read(file);

    assert.ok(!source.includes("test-user"), `${file}: no dev identity fallback`);
    assert.ok(!source.includes("DEV_USER_ID"), `${file}: no dev identity import`);
    assert.ok(!source.includes("NEXT_PUBLIC"), `${file}: nothing client-exposed`);
    assert.ok(!/secret:\s*["']/.test(source), `${file}: no hardcoded secret value`);
  }
});

test("auth-client only wraps createAuthClient and reads no env", () => {
  const source = read("src/lib/auth-client.ts");

  assert.ok(source.includes("createAuthClient"));
  assert.ok(source.includes('from "better-auth/react"'));
  assert.ok(!source.includes("process.env"));
  assert.ok(!source.includes("BETTER_AUTH_SECRET"));
});

/* --- packaging & docs ------------------------------------------------------ */

test("better-auth is a declared runtime dependency", () => {
  const pkg = JSON.parse(read("package.json")) as {
    dependencies?: Record<string, string>;
  };

  assert.ok(pkg.dependencies?.["better-auth"], "better-auth must be in dependencies");
});

test(".env.local.example documents the new env var names (empty values)", () => {
  const example = read(".env.local.example");

  assert.ok(example.includes("BETTER_AUTH_SECRET="));
  assert.ok(example.includes("BETTER_AUTH_URL="));
  // Names only — no value may be shipped in the example file.
  assert.ok(!/^BETTER_AUTH_SECRET=.+/m.test(example));
  assert.ok(!/^BETTER_AUTH_URL=.+/m.test(example));
});
