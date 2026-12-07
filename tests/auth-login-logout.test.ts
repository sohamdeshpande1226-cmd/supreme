/**
 * Tests for login/logout actions and the session endpoint (Task 22).
 *
 * Contracts under test:
 *   - sign-in initiation calls Better Auth's official signInSocial with
 *     provider "google" + disableRedirect, forwards the caller's headers
 *     untouched and returns the authorization URL;
 *   - missing/partial Google credentials short-circuit BEFORE any API
 *     initialization ("google-not-configured", zero calls) and missing
 *     auth configuration fails closed ("not-configured") — both without
 *     ever touching a database;
 *   - upstream failures (missing state tables before the migration,
 *     provider errors) degrade to an honest "unavailable" instead of
 *     throwing;
 *   - sign-out surfaces the cookie-clearing Set-Cookie headers, is
 *     idempotent without a session, and forwards disableRedirect so no
 *     Location header can appear;
 *   - describeSession is an allowlist: session token, ip address and user
 *     agent never reach the output; unauthenticated input yields
 *     authenticated:false with null halves;
 *   - the routes read no request bodies, reference no credentials, and
 *     wire the helpers with honest messages (401/503) — client-supplied
 *     ids can never become identity.
 *
 * Run on Node's built-in test runner — no framework, no network, no DB.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  describeSession,
  endSession,
  initiateGoogleSignIn,
  type GoogleSignInApi,
  type SignOutApi,
} from "../src/lib/server/authActions.ts";
import type { AuthSessionResult } from "../src/lib/server/authSession.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

function read(relativePath: string): string {
  return readFileSync(path.join(ROOT, relativePath), "utf8");
}

const WITH_CREDS = {
  NODE_ENV: "development",
  GOOGLE_CLIENT_ID: "test-client-id.apps.googleusercontent.com",
  GOOGLE_CLIENT_SECRET: "test-secret-value",
};

const AUTHORIZED_URL =
  "https://accounts.google.com/o/oauth2/v2/auth?client_id=test&state=abc";

interface CapturedSignInInput {
  body: { provider?: string; disableRedirect?: boolean; errorCallbackURL?: string };
  headers: Headers;
  returnHeaders?: boolean;
}

function fakeSignIn(
  response: { url?: string; redirect?: boolean },
  captured: CapturedSignInInput[] = [],
  failWith?: Error,
): GoogleSignInApi {
  return {
    async signInSocial(input) {
      captured.push({
        body: input.body,
        headers: input.headers,
        returnHeaders: input.returnHeaders,
      });
      if (failWith) throw failWith;
      return { headers: new Headers(), response };
    },
  };
}

/* --- login initiation ------------------------------------------------------- */

test("sign-in initiation: official API call, headers forwarded, URL returned", async () => {
  const captured: CapturedSignInInput[] = [];
  const requestHeaders = new Headers({ cookie: "better-auth.state=abc" });
  const api = fakeSignIn(
    { url: AUTHORIZED_URL, redirect: false },
    captured,
  );

  const outcome = await initiateGoogleSignIn(requestHeaders, WITH_CREDS, api);

  assert.equal(outcome.ok, true);
  assert.ok(outcome.ok && outcome.url === AUTHORIZED_URL);
  assert.ok(outcome.ok && Array.isArray(outcome.setCookies));

  // Official API contract: provider google, no Location-header redirect,
  // headers requested so cookies can be forwarded.
  assert.equal(captured.length, 1);
  assert.equal(captured[0].body.provider, "google");
  assert.equal(captured[0].body.disableRedirect, true);
  // Failed Google callbacks land on our login page (root-relative, fixed
  // server-side), where describeOAuthError turns the code into copy.
  assert.equal(captured[0].body.errorCallbackURL, "/login");
  assert.equal(captured[0].returnHeaders, true);
  assert.equal(captured[0].headers, requestHeaders, "headers pass through untouched");
});

test("sign-in initiation: missing or partial Google credentials never reach the API", async () => {
  const incompleteEnvs = [
    { NODE_ENV: "development" },
    { NODE_ENV: "development", GOOGLE_CLIENT_ID: "only-id" },
    { NODE_ENV: "development", GOOGLE_CLIENT_SECRET: "only-secret" },
    {
      NODE_ENV: "development",
      GOOGLE_CLIENT_ID: "   ",
      GOOGLE_CLIENT_SECRET: " ",
    },
  ];

  for (const env of incompleteEnvs) {
    let calls = 0;
    const api: GoogleSignInApi = {
      async signInSocial() {
        calls += 1;
        return { headers: new Headers(), response: { url: AUTHORIZED_URL } };
      },
    };

    const outcome = await initiateGoogleSignIn(new Headers(), env, api);

    assert.equal(outcome.ok, false);
    assert.ok(!outcome.ok && outcome.reason === "google-not-configured");
    assert.equal(calls, 0, "no initialization may happen without credentials");
  }
});

test("sign-in initiation: missing auth configuration fails closed", async () => {
  // Credentials exist but no database URL: getAuth throws BEFORE any pool
  // is constructed (deterministic explicit env — process.env never read).
  const outcome = await initiateGoogleSignIn(
    new Headers(),
    WITH_CREDS,
    undefined,
  );

  assert.equal(outcome.ok, false);
  assert.ok(!outcome.ok && outcome.reason === "not-configured");
  assert.ok(!outcome.ok && outcome.detail.length > 0);
});

test("sign-in initiation: upstream failures are graceful, not thrown", async () => {
  const api = fakeSignIn(
    {},
    [],
    new Error('relation "verification" does not exist'),
  );

  const outcome = await initiateGoogleSignIn(new Headers(), WITH_CREDS, api);

  assert.equal(outcome.ok, false);
  assert.ok(!outcome.ok && outcome.reason === "unavailable");
});

test("sign-in initiation: a response without an authorization URL is refused", async () => {
  const outcome = await initiateGoogleSignIn(
    new Headers(),
    WITH_CREDS,
    fakeSignIn({}),
  );

  assert.equal(outcome.ok, false);
  assert.ok(!outcome.ok && outcome.reason === "unavailable");
});

/* --- sign-out ---------------------------------------------------------------- */

test("sign-out: revokes via official API and surfaces cookie-clearing headers", async () => {
  const clearingCookie =
    "better-auth.session_token=; Max-Age=0; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT";
  const requestHeaders = new Headers({ cookie: "better-auth.session_token=x" });
  const captured: Array<{
    body?: { disableRedirect?: boolean };
    headers?: Headers;
    returnHeaders?: boolean;
  }> = [];
  const api: SignOutApi = {
    async signOut(input) {
      captured.push({
        body: input.body,
        headers: input.headers,
        returnHeaders: input.returnHeaders,
      });
      return {
        headers: new Headers({ "set-cookie": clearingCookie }),
        response: { success: true },
      };
    },
  };

  const outcome = await endSession(requestHeaders, WITH_CREDS, api);

  assert.equal(outcome.ok, true);
  assert.ok(outcome.ok && outcome.setCookies.includes(clearingCookie));
  assert.ok(outcome.ok && outcome.url === null);

  // disableRedirect keeps Location off our JSON response; returnHeaders
  // makes the clearing cookies available; headers pass through as-is.
  assert.equal(captured.length, 1);
  assert.equal(captured[0].body?.disableRedirect, true);
  assert.equal(captured[0].returnHeaders, true);
  assert.equal(captured[0].headers, requestHeaders);
});

test("sign-out: no session cookie stays successful and touches nothing", async () => {
  // Mirrors better-auth's real no-cookie path: zero database work, still
  // success + an empty cookie-forwarding list.
  const api: SignOutApi = {
    async signOut() {
      return { headers: new Headers(), response: { success: true } };
    },
  };

  const outcome = await endSession(new Headers(), WITH_CREDS, api);

  assert.equal(outcome.ok, true);
  assert.ok(outcome.ok && outcome.setCookies.length === 0);
});

test("sign-out: missing auth configuration fails closed", async () => {
  const outcome = await endSession(new Headers(), {}, undefined);

  assert.equal(outcome.ok, false);
  assert.ok(!outcome.ok && outcome.reason === "not-configured");
});

test("sign-out: runtime failure is graceful, not thrown", async () => {
  const api: SignOutApi = {
    async signOut() {
      throw new Error("connection refused");
    },
  };

  const outcome = await endSession(new Headers(), WITH_CREDS, api);

  assert.equal(outcome.ok, false);
  assert.ok(!outcome.ok && outcome.reason === "unavailable");
});

/* --- session endpoint shaping ------------------------------------------------ */

test("describeSession: unauthenticated input has no identity", () => {
  for (const result of [null, undefined] as AuthSessionResult[]) {
    const described = describeSession(result);

    assert.equal(described.authenticated, false);
    assert.equal(described.user, null);
    assert.equal(described.session, null);
  }
});

test("describeSession: allowlist strips token, ip and user agent", () => {
  const result = {
    session: {
      id: "session-id",
      token: "opaque-server-secret-value",
      userId: "user-id-1",
      expiresAt: new Date("2030-01-01T00:00:00.000Z"),
      createdAt: new Date("2029-12-01T00:00:00.000Z"),
      updatedAt: new Date("2029-12-01T00:00:00.000Z"),
      ipAddress: "203.0.113.7",
      userAgent: "secret-agent/1.0",
    },
    user: {
      id: "user-id-1",
      name: "Test User",
      email: "user@example.com",
      emailVerified: true,
      createdAt: new Date("2029-12-01T00:00:00.000Z"),
      updatedAt: new Date("2029-12-01T00:00:00.000Z"),
      image: "https://example.com/avatar.png",
    },
  } satisfies AuthSessionResult;

  const described = describeSession(result);

  assert.equal(described.authenticated, true);
  assert.deepEqual(described.user, {
    id: "user-id-1",
    name: "Test User",
    email: "user@example.com",
    emailVerified: true,
    image: "https://example.com/avatar.png",
  });
  assert.deepEqual(described.session, {
    expiresAt: "2030-01-01T00:00:00.000Z",
    createdAt: "2029-12-01T00:00:00.000Z",
  });

  // Nothing sensitive survives anywhere in the serialized output.
  const serialized = JSON.stringify(described);
  for (const forbidden of [
    "opaque-server-secret-value",
    "203.0.113.7",
    "secret-agent/1.0",
    "token",
    "ipAddress",
    "userAgent",
  ]) {
    assert.ok(!serialized.includes(forbidden), `must not leak ${forbidden}`);
  }
});

/* --- routes: wiring, honesty, no client-supplied identity -------------------- */

test("login route: helper wired, no body reads, honest messages, no credentials", () => {
  const source = read("src/app/api/auth/login/google/route.ts");

  assert.ok(source.includes("initiateGoogleSignIn"));
  assert.ok(source.includes("Google sign-in is not configured"));
  assert.ok(source.includes("Authentication is not configured"));
  assert.ok(source.includes("Sign-in is temporarily unavailable"));
  assert.ok(source.includes("outcome.url"));

  for (const forbidden of [
    "request.json",
    "request.body",
    "formData",
    "searchParams",
    "x-user-id",
    "GOOGLE_CLIENT",
  ]) {
    assert.ok(!source.includes(forbidden), `must not reference ${forbidden}`);
  }
});

test("logout route: helper wired, no body reads, honest messages", () => {
  const source = read("src/app/api/auth/logout/route.ts");

  assert.ok(source.includes("endSession"));
  assert.ok(source.includes("Authentication is not configured"));
  assert.ok(source.includes("Sign-out is temporarily unavailable"));

  for (const forbidden of [
    "request.json",
    "request.body",
    "formData",
    "searchParams",
    "x-user-id",
    "GOOGLE_CLIENT",
  ]) {
    assert.ok(!source.includes(forbidden), `must not reference ${forbidden}`);
  }
});

test("session route: safe shaping, 401 when unauthenticated, no-store", () => {
  const source = read("src/app/api/session/route.ts");

  assert.ok(source.includes("resolveAuthSession"));
  assert.ok(source.includes("describeSession"));
  assert.ok(source.includes("status: 401"));
  assert.ok(source.includes("no-store"));

  for (const forbidden of [
    "request.json",
    "request.body",
    "searchParams",
    "x-user-id",
  ]) {
    assert.ok(!source.includes(forbidden), `must not reference ${forbidden}`);
  }
});

test("authActions: official API only, no identity sources, no credential values", () => {
  const source = read("src/lib/server/authActions.ts");

  // Official Better Auth direct API.
  assert.ok(source.includes("signInSocial"));
  assert.ok(source.includes("signOut"));

  // The OAuth error redirect is a fixed root-relative constant - never
  // built from anything a client supplied.
  assert.ok(source.includes("errorCallbackURL"));
  assert.ok(source.includes('const OAUTH_ERROR_PATH = "/login"'));

  // Identity is never read from client-controlled inputs.
  for (const forbidden of [
    "x-user-id",
    "searchParams",
    "DEV_USER_ID",
    "test-user",
    "NEXT_PUBLIC",
    "GOOGLE_CLIENT_SECRET=",
  ]) {
    assert.ok(!source.includes(forbidden), `must not reference ${forbidden}`);
  }
});
