/**
 * Task 25 — Facebook OAuth bound to the authenticated session.
 *
 * The five required cases, end to end (pure behaviour via the decision
 * core and the binding comparator, wiring via source scans — the route
 * modules cannot be loaded by the plain Node runner, same reason as the
 * other OAuth suites):
 *
 *   1. missing session      — the start refuses (401, no state minted)
 *                             and the callback stops with
 *                             fb_error=auth-required before any
 *                             Facebook work;
 *   2. invalid state        — the timing-safe state gate still fails
 *                             closed with the same 400, and it runs
 *                             BEFORE any session/binding handling;
 *   3. expired state        — both flow cookies live exactly 600s and a
 *                             dropped (expired) cookie arrives missing,
 *                             which the same closed 400 refuses;
 *   4. mismatched binding   — a binding that belongs to another account
 *                             never reaches the token exchange or the
 *                             database (fb_error=auth-mismatch);
 *   5. successful binding   — the session's own id flows start → cookie
 *                             → callback and the positive path continues.
 *
 * Plus the identity rules: neither route trusts a client-supplied user
 * id, and the binding value never leaves the server.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { resolveOAuthStart, type OAuthRateDecision } from "../src/lib/social/oauthStart.ts";
import { oauthBindingMatches } from "../src/lib/social/oauthState.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

function read(relativePath: string): string {
  return readFileSync(path.join(ROOT, relativePath), "utf8");
}

const START = read("src/app/api/auth/facebook/route.ts");
const CALLBACK = read("src/app/api/auth/facebook/callback/route.ts");

const ALLOWED_RATE: OAuthRateDecision = {
  allowed: true,
  limit: 10,
  remaining: 9,
  resetAt: 60_000,
  scope: "client",
};

function startWith(userId: string | null) {
  return resolveOAuthStart({
    appId: "1234567890",
    redirectUri: "http://localhost:3000/api/auth/facebook/callback",
    scope: "public_profile",
    originAllowed: true,
    userId,
    checkRate: () => ALLOWED_RATE,
    isProduction: false,
  });
}

/* --- 1. missing session ---------------------------------------------------- */

test("missing session: start refuses with 401 and no state is minted", () => {
  // Pure: the decision core stops a null session before any challenge.
  const outcome = startWith(null);
  assert.equal(outcome.kind, "unauthenticated");

  // Wiring: the route maps that outcome to an honest 401.
  assert.ok(START.includes('case "unauthenticated":'), "outcome mapped");
  assert.ok(START.includes("status: 401"), "401 status");
  assert.ok(
    START.includes('message: "You must be signed in to connect Facebook."'),
    "fixed, honest message",
  );
  // The route never mints the challenge itself — only the core does,
  // and only on the redirect outcome.
  assert.ok(
    START.includes("outcome.state") && START.includes("outcome.binding"),
    "both cookies come from the core's redirect outcome",
  );
});

test("missing session: the callback stops with auth-required before any exchange", () => {
  assert.ok(CALLBACK.includes('fb_error: "auth-required"'), "exit exists");
  assert.ok(
    CALLBACK.includes("await resolveUserId(request.headers)"),
    "identity re-derived from the session",
  );

  const sessionAt = CALLBACK.indexOf("await resolveUserId(request.headers)");
  const nullAt = CALLBACK.indexOf("userId === null");
  const exchangeAt = CALLBACK.indexOf("const tokenUrl");
  const authExitAt = CALLBACK.indexOf('fb_error: "auth-required"');

  assert.ok(nullAt > sessionAt, "the null guard follows the resolution");
  assert.ok(authExitAt > nullAt, "the refusal returns immediately");
  assert.ok(exchangeAt > authExitAt, "no token exchange for a sessionless callback");
});

/* --- 2. invalid state ------------------------------------------------------ */

test("invalid state: the same closed 400 still gates everything after it", () => {
  assert.ok(
    CALLBACK.includes(
      "!code || !state || !savedState || !oauthStatesMatch(state, savedState)",
    ),
    "the timing-safe condition is unchanged",
  );
  assert.ok(CALLBACK.includes('message: "Invalid Facebook OAuth response"'));
  assert.ok(CALLBACK.includes("status: 400"));

  // The state gate runs BEFORE identity and binding handling — an
  // attacker cannot even reach the session comparison without a valid,
  // cookie-bound state.
  const stateAt = CALLBACK.indexOf("!oauthStatesMatch(state, savedState)");
  const sessionAt = CALLBACK.indexOf("await resolveUserId(request.headers)");
  assert.ok(stateAt > 0, "state gate present");
  assert.ok(sessionAt > stateAt, "session resolution comes after the state gate");
});

/* --- 3. expired state ------------------------------------------------------ */

test("expired state: both flow cookies live 600s and expiry fails closed", () => {
  const outcome = startWith("user-1");

  if (outcome.kind !== "redirect") assert.fail(outcome.kind);

  // The challenge's whole lifetime, unchanged from the pre-hardening flow.
  assert.equal(outcome.cookie.maxAge, 600);
  assert.equal(outcome.cookie.httpOnly, true);
  assert.equal(outcome.cookie.sameSite, "lax");
  assert.equal(outcome.cookie.path, "/");

  // The binding is stored with the SAME options object, so it cannot
  // outlive the state challenge it belongs to.
  assert.ok(
    START.includes(
      'response.cookies.set("facebook_oauth_binding", outcome.binding, outcome.cookie)',
    ),
    "binding shares the state cookie's options exactly",
  );

  // A cookie the browser has already dropped (Max-Age elapsed) arrives
  // as a MISSING value — the same `!savedState` arm of the unchanged
  // fail-closed 400 above refuses it. No separate "expired" signal, so
  // nothing about cookie age ever leaks to a prober.
  assert.ok(
    CALLBACK.includes("!code || !state || !savedState ||"),
    "missing (expired) state is refused as invalid state",
  );
});

/* --- 4. mismatched user binding -------------------------------------------- */

test("mismatched binding: another user's flow never reaches exchange or save", () => {
  // Pure: a binding issued to a different account never matches.
  assert.equal(oauthBindingMatches("user-attacker", "user-victim"), false);
  assert.equal(oauthBindingMatches("user-victim", "user-victim2"), false);

  // Wiring: the comparison gates the exchange and the save.
  assert.ok(
    CALLBACK.includes("!oauthBindingMatches(binding, userId)"),
    "the guard is a negative check — matching continues",
  );
  assert.ok(CALLBACK.includes('fb_error: "auth-mismatch"'), "mismatch exit exists");

  const bindingAt = CALLBACK.indexOf("oauthBindingMatches(binding, userId)");
  const mismatchExitAt = CALLBACK.indexOf('fb_error: "auth-mismatch"');
  const exchangeAt = CALLBACK.indexOf("const tokenUrl");
  const saveAt = CALLBACK.indexOf("await saveConnectedAccounts");

  assert.ok(mismatchExitAt > bindingAt, "the refusal returns immediately");
  assert.ok(exchangeAt > bindingAt, "before the token exchange");
  assert.ok(saveAt > bindingAt, "before any account save");
});

test("the binding is read from the flow cookie, compared to the session id", () => {
  assert.ok(
    CALLBACK.includes('request.cookies.get("facebook_oauth_binding")?.value'),
    "binding read from the cookie the start route set",
  );
  assert.ok(
    START.includes('"facebook_oauth_binding"'),
    "start route sets the same cookie name",
  );
});

/* --- 5. successful ownership binding --------------------------------------- */

test("successful binding: the session's own id flows start → cookie → callback", () => {
  // Pure: an exact match passes.
  assert.equal(oauthBindingMatches("user-42", "user-42"), true);

  // Start: the redirect outcome carries the session id as its binding.
  const outcome = startWith("user-42");
  if (outcome.kind !== "redirect") assert.fail(outcome.kind);
  assert.equal(outcome.binding, "user-42");

  // Callback: the positive path continues — the negative guard is the
  // only binding branch, so a match falls through to config, exchange,
  // discovery and the save under this very id.
  const guardAt = CALLBACK.indexOf("if (!oauthBindingMatches(binding, userId))");
  const exchangeAt = CALLBACK.indexOf("const tokenUrl");
  assert.ok(guardAt > 0 && exchangeAt > guardAt, "the guard sits before the exchange");
  assert.ok(
    CALLBACK.includes("saveConnectedAccounts({"),
    "the save remains in the flow",
  );
});

/* --- identity rules -------------------------------------------------------- */

test("neither route trusts a client-supplied user id", () => {
  const identityRead = /headers\.get\(\s*["'][^"']*(user|identity|auth)[^"']*["']/i;

  for (const [name, source] of [
    ["start", START],
    ["callback", CALLBACK],
  ] as const) {
    assert.equal(source.match(identityRead), null, `${name}: no identity header read`);
    assert.ok(!source.includes('"test-user"'), `${name}: no identity literal`);
    assert.ok(!source.includes("request.json"), `${name}: GET flow reads no body`);
    assert.equal(
      source.match(/searchParams\.get\(\s*["']user/i),
      null,
      `${name}: no user id from the query string`,
    );
  }
});

test("the binding value never leaves the server", () => {
  assert.ok(!CALLBACK.includes("${binding}"), "never echoed into a response or log");
  assert.ok(!START.includes("${"), "the start never interpolates either cookie value");
  // Only the static flags ride the redirect — the same honest shape the
  // pre-existing fb_error exits already use.
  assert.ok(CALLBACK.includes('redirectWithStatus({ fb_error: "auth-mismatch" })'));
  assert.ok(CALLBACK.includes('redirectWithStatus({ fb_error: "auth-required" })'));
});
