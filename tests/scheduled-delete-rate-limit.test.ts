/**
 * Tests for Task 9 of the social-scheduler security hardening: a
 * dedicated rate limiter on DELETE /api/scheduled-posts/[id], capped at
 * 10 requests per minute per client, with a bucket independent from
 * PATCH, POST and both Facebook OAuth limiters (five buckets in all).
 * The allowed DELETE behaviour — identity, UUID validation, ownership
 * gate, deletion responses — is pinned as unchanged, and the sibling
 * PATCH handler is pinned as still on its own Task-8 limiter.
 *
 * The route module cannot be loaded by the plain Node runner (the `@/*`
 * alias), so, like the other suites:
 *
 *   - the behavioural half exercises the exact mechanics the route
 *     wires — a real createRateLimiter at the documented cap, the shared
 *     rateLimitHeaders builder that produces the 429 headers at
 *     X-RateLimit-Limit: 10, and explicit five-bucket independence;
 *   - the wiring half source-scans the route: a second limiter instance
 *     capped at 10, the check placed BEFORE params/identity resolution
 *     and the DELETE statement, the 429 response shape, every preserved
 *     allowed-path marker, and the untouched PATCH handler.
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

/* --- the wired mechanics: 10/min per client ------------------------------ */

test("the DELETE budget allows 10 per client per minute, then rejects — and recovers", () => {
  let now = 0;
  // Same shape the route wires: perClient capped at 10, own instance.
  const limiter = createRateLimiter({
    perClient: 10,
    global: 1_000,
    windowMs: 60_000,
    now: () => now,
  });

  for (let i = 1; i <= 10; i++) {
    const decision = limiter.check("ip:192.0.2.70");
    assert.equal(decision.allowed, true, `request ${i} must pass the budget`);
    assert.equal(decision.limit, 10);
    assert.equal(decision.remaining, 10 - i);
  }

  const blocked = limiter.check("ip:192.0.2.70");
  assert.equal(blocked.allowed, false, "the 11th request must be limited");
  assert.equal(blocked.scope, "client");
  assert.equal(blocked.limit, 10);
  assert.equal(blocked.remaining, 0);

  now += 60_000;
  assert.equal(
    limiter.check("ip:192.0.2.70").allowed,
    true,
    "a fresh window restores the budget",
  );
});

test("429 responses carry Retry-After and X-RateLimit headers at limit 10", () => {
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
});

test("buckets are independent: DELETE, PATCH, POST, OAuth start, OAuth callback", () => {
  const now = 0;
  const make = (perClient: number) =>
    createRateLimiter({ perClient, global: 10_000, windowMs: 60_000, now: () => now });

  // The five caps as wired: DELETE 10 (Task 9), PATCH 20 (Task 8),
  // POST 10 (Task 7), OAuth start 10 (Task 3), OAuth callback 20
  // (Task 4) — separate instances, separate maps.
  const key = "ip:192.0.2.90";

  // Exhausting DELETE leaves every other bucket allowing.
  const deleteLike = make(10);
  const patchLike = make(20);
  const postLike = make(10);
  const startLike = make(10);
  const callbackLike = make(20);

  for (let i = 0; i < 11; i++) deleteLike.check(key);
  assert.equal(deleteLike.check(key).allowed, false, "DELETE bucket exhausted");

  assert.equal(patchLike.check(key).allowed, true, "PATCH bucket untouched");
  assert.equal(postLike.check(key).allowed, true, "POST bucket untouched");
  assert.equal(startLike.check(key).allowed, true, "OAuth start bucket untouched");
  assert.equal(callbackLike.check(key).allowed, true, "OAuth callback bucket untouched");

  // Exhausting any other bucket leaves a fresh DELETE bucket allowing.
  const others: Array<[string, number, number]> = [
    ["PATCH", 20, 21],
    ["POST", 10, 11],
    ["OAuth start", 10, 11],
    ["OAuth callback", 20, 21],
  ];

  for (const [label, cap, attempts] of others) {
    const other = make(cap);
    for (let i = 0; i < attempts; i++) other.check(key);
    assert.equal(other.check(key).allowed, false, `${label} bucket exhausted`);

    const freshDelete = make(10);
    assert.equal(
      freshDelete.check(key).allowed,
      true,
      `DELETE bucket untouched by ${label} traffic`,
    );
  }
});

/* --- route wiring (source scan) ------------------------------------------- */

test("the route now owns a second limiter: DELETE capped at 10, shared with no one", () => {
  assert.ok(ROUTE.includes('from "@/lib/server/requestGuard"'), "guard imported");
  for (const fn of ["loadGuardConfig", "createRateLimiter", "getClientKey", "rateLimitHeaders"]) {
    assert.ok(ROUTE.includes(fn), `${fn} must be used`);
  }
  assert.match(
    ROUTE,
    /SCHEDULED_POST_DELETE_PER_CLIENT_MINUTE_CAP = 10/,
    "the Task-9 cap is exactly 10",
  );
  assert.match(ROUTE, /Math\.min\(/, "cap applies as a maximum");
  assert.equal(
    ROUTE.split("createRateLimiter(").length - 1,
    2,
    "exactly two own instances: PATCH (Task 8) and DELETE (Task 9)",
  );
  assert.ok(
    ROUTE.includes("const limiter = createRateLimiter("),
    "the PATCH limiter instance is untouched",
  );
  assert.ok(
    ROUTE.includes("const deleteLimiter = createRateLimiter("),
    "the DELETE limiter is its own instance",
  );
  assert.ok(
    !ROUTE.includes("oauthStart") && !ROUTE.includes("oauthState"),
    "no OAuth module is reused for this route's limiting",
  );
});

test("the check runs before params, identity and the DELETE statement", () => {
  assert.ok(DELETE_AT > PATCH_AT, "DELETE handler exists after PATCH");

  const checkAt = DELETE_HANDLER.indexOf("deleteLimiter.check(");
  const paramsAt = DELETE_HANDLER.indexOf("await context.params");
  const identityAt = DELETE_HANDLER.indexOf("resolveUserId(request.headers)");
  const sqlAt = DELETE_HANDLER.indexOf("sql`");

  assert.ok(checkAt > 0, "DELETE checks its limiter");
  assert.ok(paramsAt > checkAt, "before params resolution");
  assert.ok(identityAt > checkAt, "before identity resolution");
  assert.ok(sqlAt > checkAt, "before any database statement");
});

test("allowed DELETE requests keep identity, UUID, ownership and responses", () => {
  const preserved = [
    "resolveUserId(request.headers)",
    "isUuid(id)",
    '"Invalid post ID"',
    "AND user_id = ${userId}",
    '"Post not found"',
    "status: 404",
    '{ success: true, message: "Post deleted" }',
    '"Failed to delete post"',
    "status: 500",
  ];

  for (const marker of preserved) {
    assert.ok(DELETE_HANDLER.includes(marker), `allowed path must keep: ${marker}`);
  }
});

test("limited requests answer 429 with Retry-After and X-RateLimit headers", () => {
  assert.ok(DELETE_HANDLER.includes("status: 429"), "429 status");
  assert.ok(
    DELETE_HANDLER.includes("rateLimitHeaders(decision)"),
    "headers come from the shared, tested builder",
  );
  assert.ok(
    DELETE_HANDLER.includes("deleting posts too quickly"),
    "honest, human-readable message",
  );
  assert.ok(
    DELETE_HANDLER.includes(
      'console.warn("[Supreme AI] Rate limit hit on DELETE /api/scheduled-posts/[id].")',
    ),
    "logged without any client-supplied payload",
  );
});

test("the PATCH handler is untouched: still first-checked by its own limiter", () => {
  const checkAt = PATCH.indexOf("limiter.check(");
  const paramsAt = PATCH.indexOf("await context.params");

  assert.ok(checkAt > 0, "PATCH still checks its limiter");
  assert.ok(paramsAt > checkAt, "PATCH still checks before params");
  assert.ok(
    !PATCH.includes("deleteLimiter"),
    "PATCH does not use the DELETE limiter (req: do not modify PATCH)",
  );
  assert.ok(PATCH.includes("updating posts too quickly"), "PATCH 429 message unchanged");
  assert.ok(
    PATCH.includes('"No fields provided for update"'),
    "PATCH validation unchanged",
  );
});
