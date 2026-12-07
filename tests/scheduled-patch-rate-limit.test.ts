/**
 * Tests for Task 8 of the social-scheduler security hardening: a
 * dedicated rate limiter on PATCH /api/scheduled-posts/[id], capped at
 * 20 requests per minute per client, with a bucket independent from the
 * POST limiter and both Facebook OAuth limiters. DELETE stays unguarded
 * (it is a separate task), and the allowed PATCH behaviour — identity,
 * UUID validation, ownership gate, status guard, responses — is pinned
 * as unchanged.
 *
 * The route module cannot be loaded by the plain Node runner (the `@/*`
 * alias), so, like the other suites:
 *
 *   - the behavioural half exercises the exact mechanics the route
 *     wires — a real createRateLimiter at the documented cap, the shared
 *     rateLimitHeaders builder that produces the 429 headers at
 *     X-RateLimit-Limit: 20, and explicit bucket independence;
 *   - the wiring half source-scans the route: its own limiter instance
 *     capped at 20, the check placed BEFORE params/identity resolution,
 *     body parsing and the UPDATE, the 429 response shape, every
 *     preserved allowed-path marker, and the untouched sibling handlers
 *     (GET/POST live in ../route.ts; DELETE gained its own Task-9
 *     limiter, pinned in scheduled-delete-rate-limit.test.ts, without
 *     ever touching PATCH's bucket).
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
  path.join(ROOT, "src", "app", "api", "scheduled-posts", "[id]", "route.ts"),
  "utf8",
);

const PATCH_AT = ROUTE.indexOf("export async function PATCH");
const DELETE_AT = ROUTE.indexOf("export async function DELETE");
const PATCH = ROUTE.slice(PATCH_AT, DELETE_AT);
const DELETE_HANDLER = ROUTE.slice(DELETE_AT);

/* --- the wired mechanics: 20/min per client ------------------------------ */

test("the PATCH budget allows 20 per client per minute, then rejects — and recovers", () => {
  let now = 0;
  // Same shape the route wires: perClient capped at 20, own instance.
  const limiter = createRateLimiter({
    perClient: 20,
    global: 1_000,
    windowMs: 60_000,
    now: () => now,
  });

  for (let i = 1; i <= 20; i++) {
    const decision = limiter.check("ip:198.51.100.70");
    assert.equal(decision.allowed, true, `request ${i} must pass the budget`);
    assert.equal(decision.limit, 20);
    assert.equal(decision.remaining, 20 - i);
  }

  const blocked = limiter.check("ip:198.51.100.70");
  assert.equal(blocked.allowed, false, "the 21st request must be limited");
  assert.equal(blocked.scope, "client");
  assert.equal(blocked.limit, 20);
  assert.equal(blocked.remaining, 0);

  now += 60_000;
  assert.equal(
    limiter.check("ip:198.51.100.70").allowed,
    true,
    "a fresh window restores the budget",
  );
});

test("429 responses carry Retry-After and X-RateLimit headers at limit 20", () => {
  const decision = {
    allowed: false,
    limit: 20,
    remaining: 0,
    resetAt: 120_000,
    scope: "client" as const,
  };

  assert.deepEqual(rateLimitHeaders(decision, 60_000), {
    "X-RateLimit-Limit": "20",
    "X-RateLimit-Remaining": "0",
    "X-RateLimit-Reset": "120",
    "Retry-After": "60",
  });

  // An already-expired window still reports at least one second.
  assert.equal(
    rateLimitHeaders({ ...decision, resetAt: 1_000 }, 60_000)["Retry-After"],
    "1",
  );
});

test("buckets are independent: PATCH, POST, OAuth start, OAuth callback", () => {
  const now = 0;
  const make = (perClient: number) =>
    createRateLimiter({ perClient, global: 10_000, windowMs: 60_000, now: () => now });

  // The four caps as wired: PATCH 20 (Task 8), POST 10 (Task 7),
  // OAuth start 10 (Task 3), OAuth callback 20 (Task 4) — separate
  // instances, separate maps.
  const patchLike = make(20);
  const postLike = make(10);
  const startLike = make(10);
  const callbackLike = make(20);

  const key = "ip:198.51.100.90";
  for (let i = 0; i < 21; i++) patchLike.check(key);
  assert.equal(patchLike.check(key).allowed, false, "PATCH bucket exhausted");

  assert.equal(postLike.check(key).allowed, true, "POST bucket untouched");
  assert.equal(startLike.check(key).allowed, true, "OAuth start bucket untouched");
  assert.equal(callbackLike.check(key).allowed, true, "OAuth callback bucket untouched");

  // ...and exhausting the other buckets leaves a fresh PATCH bucket alone.
  const patchFreshA = make(20);
  for (let i = 0; i < 21; i++) startLike.check(key);
  assert.equal(startLike.check(key).allowed, false, "OAuth start bucket exhausted");
  assert.equal(patchFreshA.check(key).allowed, true, "fresh PATCH bucket untouched");

  const patchFreshB = make(20);
  for (let i = 0; i < 21; i++) callbackLike.check(key);
  assert.equal(callbackLike.check(key).allowed, false, "OAuth callback bucket exhausted");
  assert.equal(patchFreshB.check(key).allowed, true, "fresh PATCH bucket untouched");

  const patchFreshC = make(20);
  for (let i = 0; i < 11; i++) postLike.check(key);
  assert.equal(postLike.check(key).allowed, false, "POST bucket exhausted");
  assert.equal(patchFreshC.check(key).allowed, true, "fresh PATCH bucket untouched");
});

/* --- route wiring (source scan) ------------------------------------------- */

test("the PATCH handler owns a dedicated limiter capped at 20, shared with no one", () => {
  assert.ok(ROUTE.includes('from "@/lib/server/requestGuard"'), "guard imported");
  for (const fn of ["loadGuardConfig", "createRateLimiter", "getClientKey", "rateLimitHeaders"]) {
    assert.ok(ROUTE.includes(fn), `${fn} must be used`);
  }
  assert.match(
    ROUTE,
    /SCHEDULED_POST_PATCH_PER_CLIENT_MINUTE_CAP = 20/,
    "the Task-8 cap is exactly 20",
  );
  assert.match(ROUTE, /Math\.min\(/, "cap applies as a maximum");
  assert.equal(
    ROUTE.split("createRateLimiter(").length - 1,
    2,
    "one instance per handler — PATCH (this task) and DELETE (Task 9) — never shared with POST or OAuth",
  );
  assert.ok(
    ROUTE.includes("const limiter = createRateLimiter("),
    "PATCH's own instance is untouched",
  );
  assert.ok(
    !ROUTE.includes("oauthStart") && !ROUTE.includes("oauthState"),
    "no OAuth module is reused for this route's limiting",
  );
});

test("the check runs before params, identity, body parsing and the UPDATE", () => {
  assert.ok(PATCH_AT > 0, "PATCH handler exists");

  const checkAt = PATCH.indexOf("limiter.check(");
  const paramsAt = PATCH.indexOf("await context.params");
  const identityAt = PATCH.indexOf("resolveUserId(request.headers)");
  const jsonAt = PATCH.indexOf("request.json()");
  const sqlAt = PATCH.indexOf("sql`");

  assert.ok(checkAt > 0, "PATCH checks its limiter");
  assert.ok(paramsAt > checkAt, "before params resolution");
  assert.ok(identityAt > checkAt, "before identity resolution");
  assert.ok(jsonAt > checkAt, "before the body is parsed");
  assert.ok(sqlAt > checkAt, "before any database statement");
});

test("allowed PATCH requests keep identity, UUID, ownership and responses; status rejected", () => {
  const preserved = [
    "resolveUserId(request.headers)",
    "isUuid(id)",
    '"Invalid post ID"',
    '"Invalid JSON body"',
    '"Invalid request body"',
    '"Invalid content"',
    '"Invalid scheduled time"',
    '"Invalid media URL"',
    '"No fields provided for update"',
    "AND user_id = ${userId}",
    '"Post not found"',
    "status: 404",
    "{ success: true, post: result[0] }",
    '"Failed to update post"',
    "status: 500",
  ];

  for (const marker of preserved) {
    assert.ok(PATCH.includes(marker), `allowed path must keep: ${marker}`);
  }

  // Task 14 (D3) moved these pins forward: the per-value status
  // allow-list is gone BY DESIGN — any own "status" key is rejected
  // before the UPDATE, answered with the shared message.
  assert.ok(PATCH.includes("statusFieldError(body)"), "status guard present");
  assert.ok(PATCH.includes("message: statusError"), "shared 400 message");
  assert.ok(!PATCH.includes('"Invalid post status"'), "old per-value message gone");
  assert.ok(
    !PATCH.includes('["pending", "published", "failed"]'),
    "old allow-list gone",
  );
});

test("limited requests answer 429 with Retry-After and X-RateLimit headers", () => {
  assert.ok(PATCH.includes("status: 429"), "429 status");
  assert.ok(
    PATCH.includes("rateLimitHeaders(decision)"),
    "headers come from the shared, tested builder",
  );
  assert.ok(PATCH.includes("updating posts too quickly"), "honest, human-readable message");
  assert.ok(
    PATCH.includes(
      'console.warn("[Supreme AI] Rate limit hit on /api/scheduled-posts/[id].")',
    ),
    "logged without any client-supplied payload",
  );
});

test("DELETE never reuses PATCH's limiter, and its behaviour markers stay intact", () => {
  // Task 9 gave DELETE its own guard (deleteLimiter, cap 10) — but it
  // must not consume PATCH's bucket, and its allowed path must not
  // change. The DELETE guard itself is pinned in
  // scheduled-delete-rate-limit.test.ts.
  assert.ok(DELETE_AT > PATCH_AT, "DELETE handler exists after PATCH");
  assert.equal(
    ROUTE.split("limiter.check(").length - 1,
    1,
    "PATCH's limiter is used exactly once — by PATCH (DELETE uses deleteLimiter)",
  );
  assert.ok(
    PATCH.indexOf("limiter.check(") < PATCH.indexOf("await context.params"),
    "PATCH still checks before params",
  );

  const untouched = [
    "resolveUserId(request.headers)",
    "isUuid(id)",
    '"Invalid post ID"',
    "AND user_id = ${userId}",
    '"Post not found"',
    '"Post deleted"',
    '"Failed to delete post"',
  ];
  for (const marker of untouched) {
    assert.ok(DELETE_HANDLER.includes(marker), `DELETE must keep: ${marker}`);
  }
});
