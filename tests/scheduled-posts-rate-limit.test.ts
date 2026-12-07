/**
 * Tests for Task 7 of the social-scheduler security hardening: a
 * dedicated rate limiter on POST /api/scheduled-posts, capped at 10
 * requests per minute per client, with buckets independent from both
 * Facebook OAuth route limiters.
 *
 * The route module cannot be loaded by the plain Node runner (the `@/*`
 * alias), so, like the OAuth suites:
 *
 *   - the behavioural half exercises the exact mechanics the route
 *     wires — a real createRateLimiter at the documented cap, the shared
 *     rateLimitHeaders builder that produces the 429 headers, and
 *     explicit three-bucket independence (OAuth start / OAuth callback /
 *     scheduled-posts);
 *   - the wiring half source-scans the route: its own limiter instance
 *     capped at 10, the check placed BEFORE body parsing and any
 *     database write (and before identity resolution), the 429 response
 *     shape, the untouched allowed-request behaviour (identity,
 *     validation, ownership gate, 201), and that GET stays unlimited —
 *     only POST is guarded (req: PATCH/DELETE untouched entirely).
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  createRateLimiter,
  rateLimitHeaders,
} from "../src/lib/server/requestGuard.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

const ROUTE = readFileSync(
  path.join(ROOT, "src", "app", "api", "scheduled-posts", "route.ts"),
  "utf8",
);

/* --- the wired mechanics: 10/min per client ------------------------------ */

test("the POST budget allows 10 per client per minute, then rejects — and recovers", () => {
  let now = 0;
  // Same shape the route wires: perClient capped at 10, own instance.
  const limiter = createRateLimiter({
    perClient: 10,
    global: 1_000,
    windowMs: 60_000,
    now: () => now,
  });

  for (let i = 1; i <= 10; i++) {
    const decision = limiter.check("ip:203.0.113.70");
    assert.equal(decision.allowed, true, `request ${i} must pass the budget`);
    assert.equal(decision.limit, 10);
    assert.equal(decision.remaining, 10 - i);
  }

  const blocked = limiter.check("ip:203.0.113.70");
  assert.equal(blocked.allowed, false, "the 11th request must be limited");
  assert.equal(blocked.scope, "client");
  assert.equal(blocked.limit, 10);
  assert.equal(blocked.remaining, 0);

  now += 60_000;
  assert.equal(
    limiter.check("ip:203.0.113.70").allowed,
    true,
    "a fresh window restores the budget",
  );
});

test("429 responses carry Retry-After and the X-RateLimit headers", () => {
  const decision = {
    allowed: false,
    limit: 10,
    remaining: 0,
    resetAt: 120_000,
    scope: "client" as const,
  };

  assert.deepEqual(rateLimitHeaders(decision, 60_000), {
    "X-RateLimit-Limit": "10",
    "X-RateLimit-Remaining": "0",
    "X-RateLimit-Reset": "120",
    "Retry-After": "60",
  });

  // An already-expired window still reports at least one second.
  assert.equal(
    rateLimitHeaders({ ...decision, resetAt: 1_000 }, 60_000)["Retry-After"],
    "1",
  );

  // The default clock argument exists (route calls it with one argument).
  const headers = rateLimitHeaders({ ...decision, resetAt: Date.now() + 30_000 });
  assert.equal(headers["X-RateLimit-Limit"], "10");
  assert.ok(Number(headers["Retry-After"]) >= 1);
});

test("buckets are independent: OAuth start, OAuth callback, scheduled-posts", () => {
  const now = 0;
  const make = (perClient: number) =>
    createRateLimiter({ perClient, global: 10_000, windowMs: 60_000, now: () => now });

  // The three caps as wired: start 10 (Task 3), callback 20 (Task 4),
  // scheduled-posts 10 (Task 7) — separate instances, separate maps.
  const startLike = make(10);
  const callbackLike = make(20);
  const postLike = make(10);

  const key = "ip:203.0.113.90";
  for (let i = 0; i < 11; i++) postLike.check(key);
  assert.equal(postLike.check(key).allowed, false, "post bucket exhausted");

  assert.equal(
    startLike.check(key).allowed,
    true,
    "OAuth start bucket untouched by post traffic",
  );
  assert.equal(
    callbackLike.check(key).allowed,
    true,
    "OAuth callback bucket untouched by post traffic",
  );

  // ...and exhausting an OAuth bucket leaves a fresh post bucket alone.
  const postLikeFresh = make(10);
  for (let i = 0; i < 21; i++) callbackLike.check(key);
  assert.equal(callbackLike.check(key).allowed, false, "callback bucket exhausted");
  assert.equal(
    postLikeFresh.check(key).allowed,
    true,
    "post bucket untouched by OAuth callback traffic",
  );
});

/* --- route wiring (source scan) ------------------------------------------- */

const postAt = ROUTE.indexOf("export async function POST");
const POST = ROUTE.slice(postAt);
const GET_SEGMENT = ROUTE.slice(ROUTE.indexOf("export async function GET"), postAt);

test("the route owns a dedicated limiter capped at 10, shared with no one", () => {
  assert.ok(ROUTE.includes('from "@/lib/server/requestGuard"'), "guard imported");
  for (const fn of ["loadGuardConfig", "createRateLimiter", "getClientKey", "rateLimitHeaders"]) {
    assert.ok(ROUTE.includes(fn), `${fn} must be used`);
  }
  assert.match(
    ROUTE,
    /SCHEDULED_POST_PER_CLIENT_MINUTE_CAP = 10/,
    "the Task-7 cap is exactly 10",
  );
  assert.match(ROUTE, /Math\.min\(/, "cap applies as a maximum");
  assert.equal(
    ROUTE.split("createRateLimiter(").length - 1,
    1,
    "one own limiter instance — not imported from the OAuth routes",
  );
  assert.ok(
    !ROUTE.includes("oauthStart") && !ROUTE.includes("oauthState"),
    "no OAuth module is reused for this route's limiting",
  );
});

test("the check runs before body parsing, DB writes and identity resolution", () => {
  assert.ok(postAt > 0, "POST handler exists");

  const checkAt = POST.indexOf("limiter.check(");
  const jsonAt = POST.indexOf("request.json()");
  const sqlAt = POST.indexOf("sql`");
  const identityAt = POST.indexOf("resolveUserId(request.headers)");

  assert.ok(checkAt > 0, "POST checks its limiter");
  assert.ok(jsonAt > checkAt, "before the body is parsed");
  assert.ok(sqlAt > checkAt, "before any database statement");
  assert.ok(identityAt > checkAt, "a rejected request resolves no identity");
});

test("allowed requests keep identity, validation, ownership and the 201", () => {
  const preserved = [
    "resolveUserId(request.headers)",
    "validateAccountSelection",
    "status: 201",
    "AND user_id",
    '"Content is required"',
    '"Invalid JSON body"',
    '"Invalid social account ID"',
    '"Failed to create post"',
  ];

  for (const marker of preserved) {
    assert.ok(POST.includes(marker), `allowed path must keep: ${marker}`);
  }
});

test("limited requests answer 429 with Retry-After and X-RateLimit headers", () => {
  assert.ok(POST.includes("status: 429"), "429 status");
  assert.ok(
    POST.includes("rateLimitHeaders(decision)"),
    "headers come from the shared, tested builder",
  );
  assert.ok(POST.includes("creating posts too quickly"), "honest, human-readable message");
  assert.ok(
    POST.includes('console.warn("[Supreme AI] Rate limit hit on /api/scheduled-posts.")'),
    "logged without any client-supplied payload",
  );
});

test("only POST is guarded: GET stays unlimited, PATCH/DELETE elsewhere untouched", () => {
  assert.ok(
    !GET_SEGMENT.includes("limiter.check("),
    "GET must not be rate-limited (requirement: ONLY POST)",
  );
  assert.ok(
    !ROUTE.includes("PATCH") && !ROUTE.includes("DELETE"),
    "this file never touches the [id] handlers (separate tasks)",
  );
});
