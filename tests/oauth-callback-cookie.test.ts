/**
 * Tests for Task 6 of the social-scheduler security hardening: reliable
 * facebook_oauth_state cleanup on EVERY callback exit path.
 *
 * The callback route module cannot be loaded by the plain Node runner (the
 * `@/*` alias and `next/server`), so the guarantees are pinned in two
 * halves, matching the house style of the other OAuth suites:
 *
 *   - behavioural: Next's REAL ResponseCookies.delete (the exact code the
 *     route's `response.cookies.delete(...)` runs) is invoked directly and
 *     the serialised Set-Cookie is inspected — empty value, already
 *     expired, and Path=/ so it matches the path the OAuth start route
 *     SETS the cookie with (a browser only removes a cookie when name and
 *     path match the original);
 *   - wiring: the route has exactly ONE clearing call site, living in a
 *     helper that every exit — JSON error, redirect, 429 or success —
 *     passes through, plus the inventory of all ten exit paths, no secret
 *     ever logged, and the Task 4/5 guards (rate limit, timing-safe
 *     state) untouched.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// Next's own cookie implementation — the very code the route delegates to.
// Default import: the file is CommonJS, so this is module.exports at
// runtime and the synthetic default satisfies TypeScript.
import nextEdgeCookies from "../node_modules/next/dist/compiled/@edge-runtime/cookies/index.js";

import { resolveOAuthStart, type OAuthRateDecision } from "../src/lib/social/oauthStart.ts";

const { ResponseCookies } = nextEdgeCookies as typeof import("../node_modules/next/dist/compiled/@edge-runtime/cookies/index.js");

const ROOT = fileURLToPath(new URL("..", import.meta.url));

const ROUTE = readFileSync(
  path.join(ROOT, "src", "app", "api", "auth", "facebook", "callback", "route.ts"),
  "utf8",
);

const STATE_COOKIE = "facebook_oauth_state";

/* --- behavioural: what the browser actually receives ---------------------- */

test("Next's real delete() emits a clearable, expired, Path=/ Set-Cookie", () => {
  const headers = new Headers();
  const jar = new ResponseCookies(headers);

  jar.delete(STATE_COOKIE);

  const setCookie = headers.get("set-cookie");
  assert.ok(setCookie, "a Set-Cookie header must be written");
  assert.ok(
    setCookie.startsWith(`${STATE_COOKIE}=;`) || setCookie.startsWith(`${STATE_COOKIE}=`),
    "the original cookie's name, with an empty value",
  );
  assert.match(setCookie, /Expires=Thu, 01 Jan 1970/i, "already expired — removal, not a write");
  assert.match(setCookie, /Path=\//, "Path=/ so the browser matches the original cookie");
});

test("the deletion path equals the path the start route sets (req 5 pairing)", () => {
  const allowedRate: OAuthRateDecision = {
    allowed: true,
    limit: 10,
    remaining: 9,
    resetAt: 60_000,
    scope: "client",
  };
  const started = resolveOAuthStart({
    appId: "1",
    redirectUri: "http://localhost:3000/api/auth/facebook/callback",
    scope: "public_profile",
    originAllowed: true,
    userId: "session-user-1",
    checkRate: () => allowedRate,
    isProduction: false,
  });

  assert.equal(started.kind, "redirect");
  if (started.kind !== "redirect") return;
  assert.equal(started.cookie.path, "/", "the start route sets Path=/");

  // What the callback's delete() serialises for that same cookie:
  const headers = new Headers();
  new ResponseCookies(headers).delete(STATE_COOKIE);
  const setCookie = headers.get("set-cookie") ?? "";

  assert.match(setCookie, /Path=\//, "the delete also carries Path=/");
  assert.equal(
    setCookie.includes("Path=/") && started.cookie.path === "/",
    true,
    "set path and delete path must be identical for the browser to clear it",
  );
});

/* --- wiring: one helper, every exit path ---------------------------------- */

test("exactly one clearing call site, inside the shared helper", () => {
  assert.equal(
    ROUTE.split("cookies.delete(").length - 1,
    1,
    "one consistent cookie-clearing helper (req 4)",
  );

  const helperAt = ROUTE.indexOf("function clearStateCookie");
  const deleteAt = ROUTE.indexOf("cookies.delete(");
  assert.ok(helperAt > 0, "the helper exists");
  assert.ok(deleteAt > helperAt, "the single delete lives inside the helper");
  assert.equal(
    ROUTE.split("return clearStateCookie(response);").length - 1,
    1,
    "the helper is applied exactly once, by GET",
  );
});

test("GET is a thin wrapper: dispatch, clear, return — nothing else", () => {
  const getAt = ROUTE.indexOf("export async function GET");
  const handleAt = ROUTE.indexOf("async function handleCallback");
  assert.ok(getAt > 0 && handleAt > getAt, "wrapper defined before the implementation");

  const wrapper = ROUTE.slice(getAt, handleAt);

  assert.ok(wrapper.includes("await handleCallback("), "dispatches to the implementation");
  assert.ok(wrapper.includes("clearStateCookie(response)"), "clears on the way out");
  assert.equal(
    (wrapper.match(/\breturn\b/g) ?? []).length,
    1,
    "a single return: the cleared response",
  );
  assert.ok(
    !wrapper.includes("NextResponse.json"),
    "no exit can be constructed outside the wrapper's reach",
  );
});

test("all ten callback exit paths exist inside handleCallback (req 2)", () => {
  const handleAt = ROUTE.indexOf("async function handleCallback");
  const impl = ROUTE.slice(handleAt);

  const exits = [
    ["rate limited", "status: 429"],
    ["missing/mismatched/malformed state", '"Invalid Facebook OAuth response"'],
    ["not configured", '"Facebook OAuth is not configured"'],
    ["token exchange failure", '"Facebook token exchange failed"'],
    ["token exchange network failure", '"Facebook connection failed"'],
    ["discovery (page list) failure, HTTP", 'fb_error: "pages-unavailable"'],
    ["discovery (page list) failure, network", 'fb_error: "pages-unavailable"'],
    ["no pages", 'fb_error: "no-pages"'],
    ["account saving failure", 'fb_error: "save-failed"'],
    ["success", "redirectWithStatus(flags)"],
  ] as const;

  for (const [label, marker] of exits) {
    assert.ok(impl.includes(marker), `exit must exist: ${label}`);
  }

  // The page-list failure has two separate returns (HTTP error + network).
  assert.equal(impl.split('fb_error: "pages-unavailable"').length - 1, 2);
});

/* --- hygiene and non-regression (req 6 and req 8) -------------------------- */

test("no log line or response body carries state or token material", () => {
  const consoleLines = ROUTE.split("\n").filter((line) => line.includes("console."));
  assert.ok(consoleLines.length >= 3, "existing logs are still there to inspect");

  const secretVars = /\b(savedState|userToken|appSecret|appsecretProof|tokenData|state)\b/;

  for (const line of consoleLines) {
    assert.equal(line.match(secretVars), null, `log must not leak: ${line.trim()}`);
  }

  // Response bodies are static strings — no interpolation of the state.
  assert.ok(!ROUTE.includes("${state}"), "state never echoed into a response");
  assert.ok(!ROUTE.includes("${savedState}"), "cookie value never echoed into a response");
});

test("timing-safe comparison and rate limiting are untouched (req 8)", () => {
  assert.ok(ROUTE.includes("limiter.check("), "rate limit still first");
  assert.ok(
    ROUTE.includes("!oauthStatesMatch(state, savedState)"),
    "timing-safe state check still in place",
  );
  assert.ok(!ROUTE.includes("state !== savedState"), "plain compare still gone");
  assert.ok(!ROUTE.includes("evaluateOrigin"), "still rate limiting only");
});
