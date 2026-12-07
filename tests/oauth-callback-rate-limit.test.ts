/**
 * Tests for Task 4 of the social-scheduler security hardening: a
 * dedicated rate limiter on the Facebook OAuth CALLBACK route, capped at
 * 20 requests per minute per client, with its bucket separate from the
 * OAuth start route's.
 *
 * The callback route module cannot be loaded by the plain Node runner (the
 * `@/*` alias and `next/server`), so:
 *
 *   - the behavioural half tests the exact mechanics the route wires —
 *     a real createRateLimiter at the documented cap, and the shared
 *     rateLimitHeaders() that builds the 429 headers the route returns;
 *   - the wiring half source-scans the route to pin that it owns its own
 *     limiter (capped at 20, no shared instance), checks it BEFORE any
 *     callback work, answers 429 with those headers, guards with RATE
 *     LIMITING ONLY (no origin gate that could break a valid facebook.com
 *     redirect), and that the flow and cookie cleanup are byte-for-byte
 *     untouched (requirements 4, 5 and 7) — with the state comparison now
 *     being Task 5's timing-safe one, which replaced the plain compare
 *     this suite originally pinned.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createRateLimiter } from "../src/lib/server/requestGuard.ts";
import { rateLimitHeaders, type OAuthRateDecision } from "../src/lib/social/oauthStart.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

const ROUTE = readFileSync(
  path.join(ROOT, "src", "app", "api", "auth", "facebook", "callback", "route.ts"),
  "utf8",
);

/* --- the wired mechanics:20/min per client ------------------------------- */

test("the callback budget allows 20 per client per minute, then rejects", () => {
  const now = 0;
  // Same shape the route wires: perClient capped at 20, its own instance.
  const limiter = createRateLimiter({
    perClient: 20,
    global: 1_000,
    windowMs: 60_000,
    now: () => now,
  });

  for (let i = 1; i <= 20; i++) {
    const decision = limiter.check("ip:203.0.113.50");
    assert.equal(decision.allowed, true, `request ${i} must pass the budget`);
    assert.equal(decision.limit, 20);
    assert.equal(decision.remaining, 20 - i);
  }

  const blocked = limiter.check("ip:203.0.113.50");
  assert.equal(blocked.allowed, false, "the 21st request must be limited");
  assert.equal(blocked.scope, "client");
  assert.equal(blocked.limit, 20);
  assert.equal(blocked.remaining, 0);
});

test("429 responses carry Retry-After and the X-RateLimit headers", () => {
  const rate: OAuthRateDecision = {
    allowed: false,
    limit: 20,
    remaining: 0,
    resetAt: 120_000,
    scope: "client",
  };

  assert.deepEqual(rateLimitHeaders(rate, 60_000), {
    "X-RateLimit-Limit": "20",
    "X-RateLimit-Remaining": "0",
    "X-RateLimit-Reset": "120",
    "Retry-After": "60",
  });

  // A window that already expired still reports at least one second.
  const expired = { ...rate, resetAt: 1_000 };
  assert.equal(rateLimitHeaders(expired, 60_000)["Retry-After"], "1");
});

test("the callback bucket is separate from the OAuth start bucket", () => {
  const now = 0;
  // The two routes each construct their own limiter instance; sharing a
  // client key across them must not share counts.
  const startRouteLimiter = createRateLimiter({
    perClient: 10,
    global: 1_000,
    windowMs: 60_000,
    now: () => now,
  });
  const callbackLimiter = createRateLimiter({
    perClient: 20,
    global: 1_000,
    windowMs: 60_000,
    now: () => now,
  });

  const key = "ip:198.51.100.4";
  for (let i = 0; i < 10; i++) startRouteLimiter.check(key);
  assert.equal(startRouteLimiter.check(key).allowed, false, "start bucket exhausted");

  const callbackDecision = callbackLimiter.check(key);
  assert.equal(
    callbackDecision.allowed,
    true,
    "the callback bucket must be untouched by the start route's traffic",
  );
  assert.equal(callbackDecision.remaining, 19);
});

test("the callback budget recovers after the window", () => {
  let now = 0;
  const limiter = createRateLimiter({
    perClient: 20,
    global: 1_000,
    windowMs: 60_000,
    now: () => now,
  });

  for (let i = 0; i < 20; i++) limiter.check("ip:203.0.113.60");
  assert.equal(limiter.check("ip:203.0.113.60").allowed, false);

  now += 60_000;
  assert.equal(limiter.check("ip:203.0.113.60").allowed, true, "fresh window");
});

/* --- route wiring (source scan) ------------------------------------------- */

test("the route owns a dedicated limiter capped at 20 per client", () => {
  assert.ok(ROUTE.includes('from "@/lib/server/requestGuard"'), "guard imported");
  for (const fn of ["loadGuardConfig", "createRateLimiter", "getClientKey"]) {
    assert.ok(ROUTE.includes(fn), `${fn} must be used`);
  }
  assert.match(
    ROUTE,
    /OAUTH_CALLBACK_PER_CLIENT_MINUTE_CAP = 20/,
    "the Task-4 cap is exactly 20",
  );
  assert.match(ROUTE, /Math\.min\(/, "cap applies as a maximum");
  assert.ok(
    !ROUTE.includes("resolveOAuthStart"),
    "the start route's decision core must not be reused — own bucket, own wiring",
  );
});

test("the limit runs before any callback work, with no other gate", () => {
  const checkAt = ROUTE.indexOf("limiter.check(");
  const flowAt = ROUTE.indexOf('searchParams.get("code")');

  assert.ok(checkAt > 0, "the route checks its limiter");
  assert.ok(flowAt > checkAt, "the check must run before state/flow handling");
  assert.ok(
    !ROUTE.includes("evaluateOrigin"),
    "rate limiting ONLY: no origin gate that could break a valid facebook.com redirect",
  );
});

test("limited requests answer 429 with Retry-After and X-RateLimit headers", () => {
  assert.ok(ROUTE.includes("status: 429"), "429 status");
  assert.ok(
    ROUTE.includes("rateLimitHeaders("),
    "headers come from the shared, tested builder",
  );
  assert.ok(
    ROUTE.includes('from "@/lib/social/oauthStart"'),
    "the shared builder is imported",
  );
  assert.ok(
    ROUTE.includes("Too many login attempts"),
    "honest, human-readable 429 message",
  );
});

test("the callback flow and cookie cleanup stay untouched; state check is timing-safe", () => {
  // Requirement 4/5/7: everything below the guard must remain as it was,
  // with the one deliberate exception of Task 5's timing-safe state check.
  assert.ok(
    ROUTE.includes("!oauthStatesMatch(state, savedState)"),
    "state comparison is the timing-safe one (Task 5)",
  );
  assert.ok(
    !ROUTE.includes("state !== savedState"),
    "the plain short-circuiting compare must be gone",
  );
  assert.ok(ROUTE.includes("redirectWithStatus"), "redirect helper unchanged");
  assert.ok(
    ROUTE.includes('response.cookies.delete("facebook_oauth_state")'),
    "cookie cleanup unchanged",
  );
  assert.ok(ROUTE.includes("graph.facebook.com"), "token exchange target unchanged");
  assert.ok(ROUTE.includes('"Facebook token exchange failed"'), "error path unchanged");
  assert.ok(ROUTE.includes("saveConnectedAccounts"), "account saving unchanged");
  assert.ok(ROUTE.includes("instagramScopesEnabled()"), "Instagram flag hook unchanged");
  assert.ok(
    ROUTE.includes("resolveUserId(request.headers)"),
    "Task-2 identity resolution still in place",
  );
});
