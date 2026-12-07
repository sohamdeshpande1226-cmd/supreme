/**
 * Tests for the Google login provider configuration (Task 21).
 *
 * Contracts under test:
 *   - the Google provider uses Better Auth's official shape and is built
 *     ONLY from GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET (env-injected,
 *     never hardcoded, never client-visible);
 *   - missing or half-present credentials omit the provider entirely —
 *     no half-configured provider, and better-auth initialization still
 *     succeeds, so the production build and server boot cannot break;
 *   - the documented callback URL matches better-auth's pinned routing
 *     ({origin}{basePath}/callback/google, basePath default /api/auth)
 *     and .env.local.example carries the exact URI to register;
 *   - the Facebook platform OAuth routes are untouched by this task;
 *   - no Google value ever appears in client-side files.
 *
 * Run on Node's built-in test runner — no framework, no network, no DB.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { betterAuth } from "better-auth";

import {
  buildAuthOptions,
  buildSocialProviders,
} from "../src/lib/server/authConfig.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

function read(relativePath: string): string {
  return readFileSync(path.join(ROOT, relativePath), "utf8");
}

const WITH_CREDS = {
  NODE_ENV: "development",
  GOOGLE_CLIENT_ID: "test-client-id.apps.googleusercontent.com",
  GOOGLE_CLIENT_SECRET: "test-secret-value",
};

/* --- provider configuration ------------------------------------------------ */

test("google provider is configured when both credentials are present", () => {
  const providers = buildSocialProviders(WITH_CREDS);

  assert.deepEqual(providers, {
    google: {
      clientId: "test-client-id.apps.googleusercontent.com",
      clientSecret: "test-secret-value",
    },
  });

  // …and lands in the better-auth options. (The type also allows a lazy
  // function form; our builder always produces the plain object.)
  const options = buildAuthOptions(WITH_CREDS);
  const google = options.socialProviders?.google;
  assert.ok(google && typeof google === "object");
  assert.equal(google.clientId, "test-client-id.apps.googleusercontent.com");
  assert.equal(google.clientSecret, "test-secret-value");
});

test("missing or half-present credentials omit the provider entirely", () => {
  const incompleteEnvs = [
    { NODE_ENV: "development" },
    { NODE_ENV: "development", GOOGLE_CLIENT_ID: "only-id" },
    { NODE_ENV: "development", GOOGLE_CLIENT_SECRET: "only-secret" },
    // Blank/whitespace values count as absent, not as credentials.
    {
      NODE_ENV: "development",
      GOOGLE_CLIENT_ID: "   ",
      GOOGLE_CLIENT_SECRET: " ",
    },
  ];

  for (const env of incompleteEnvs) {
    const label = JSON.stringify(env);

    assert.equal(buildSocialProviders(env), undefined, label);
    assert.equal(
      buildAuthOptions(env).socialProviders?.google,
      undefined,
      `${label}: no half-configured google provider`,
    );
  }
});

test("absent Google credentials cannot break initialization", () => {
  // Full better-auth init with the Task-20 options: no Google provider, no
  // database. Initialization must not throw — this is the same code path
  // `next build` and server boot rely on.
  const options = buildAuthOptions({
    NODE_ENV: "development",
    BETTER_AUTH_SECRET: "t".repeat(40),
  });

  assert.doesNotThrow(() => betterAuth(options));
});

/* --- credentials stay server-side ------------------------------------------ */

test("credentials are read from env, never hardcoded", () => {
  const source = read("src/lib/server/authConfig.ts");

  assert.ok(source.includes("env.GOOGLE_CLIENT_ID"));
  assert.ok(source.includes("env.GOOGLE_CLIENT_SECRET"));
  assert.ok(!/clientId:\s*["']/.test(source), "no literal clientId");
  assert.ok(!/clientSecret:\s*["']/.test(source), "no literal clientSecret");
});

test("no Google value or public-prefixed var reaches client-side files", () => {
  const client = read("src/lib/auth-client.ts");

  assert.ok(!client.includes("GOOGLE_CLIENT"), "auth-client must not know Google creds");
  assert.ok(!client.includes("NEXT_PUBLIC_GOOGLE"));

  const authConfig = read("src/lib/server/authConfig.ts");
  assert.ok(!authConfig.includes("NEXT_PUBLIC_GOOGLE"));
});

/* --- callback URL ----------------------------------------------------------- */

test("callback URL: localhost default, production origin, provider id", () => {
  // The redirect URI is {baseURL}/api/auth/callback/google: the origin comes
  // from baseURL, the path from the default basePath plus the provider id.
  const dev = buildAuthOptions({ NODE_ENV: "development" });
  assert.equal(dev.baseURL, "http://localhost:3000");
  assert.equal(
    `${dev.baseURL}/api/auth/callback/google`,
    "http://localhost:3000/api/auth/callback/google",
  );

  // Production origin is operator-set via BETTER_AUTH_URL and used verbatim —
  // no production origin is hardcoded anywhere in the repository.
  const prod = buildAuthOptions({
    NODE_ENV: "production",
    BETTER_AUTH_URL: "https://example.com",
  });
  assert.equal(prod.baseURL, "https://example.com");

  // The provider id is the second half of the callback path; pin it against
  // the installed package so the documented URL cannot silently drift.
  const googleProvider = read(
    "node_modules/@better-auth/core/dist/social-providers/google.mjs",
  );
  assert.ok(
    googleProvider.includes('id: "google"'),
    "google provider id changed — re-verify the documented Google callback URL",
  );
});

test("documented callback URL matches better-auth's pinned routing", () => {
  // Our config must NOT override basePath: the documented URL depends on
  // better-auth's default ("/api/auth").
  const options = buildAuthOptions(WITH_CREDS);
  assert.equal(options.basePath, undefined);

  // Pin the pinned library's routing: the OAuth callback endpoint is
  // "/callback/:id", so Google's redirect URI is {origin}/api/auth/callback/google.
  const callbackRoute = read(
    "node_modules/better-auth/dist/api/routes/callback.mjs",
  );
  assert.ok(
    callbackRoute.includes('"/callback/:id"'),
    "better-auth callback route changed — re-verify the documented Google callback URL",
  );

  // The exact URI operators must register is documented in the example env.
  const example = read(".env.local.example");
  assert.ok(example.includes("GOOGLE_CLIENT_ID="));
  assert.ok(example.includes("GOOGLE_CLIENT_SECRET="));
  assert.ok(
    example.includes("/api/auth/callback/google"),
    "example must document the exact callback URI",
  );
  // Names only — no credential values may be shipped.
  assert.ok(!/^GOOGLE_CLIENT_ID=.+/m.test(example));
  assert.ok(!/^GOOGLE_CLIENT_SECRET=.+/m.test(example));
});

/* --- Facebook routes stay untouched ---------------------------------------- */

test("Facebook platform OAuth routes remain untouched by this task", () => {
  const start = read("src/app/api/auth/facebook/route.ts");
  const callback = read("src/app/api/auth/facebook/callback/route.ts");

  // Distinctive markers from the Task-4 hardening — still present, unchanged.
  assert.ok(start.includes("resolveOAuthStart"));
  assert.ok(start.includes("export async function GET"));
  assert.ok(callback.includes("saveConnectedAccounts"));
  assert.ok(callback.includes('from "@/lib/server/session"'));
});
