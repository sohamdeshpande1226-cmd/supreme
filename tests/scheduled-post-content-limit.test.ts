/**
 * Tests for Task 10 of the social-scheduler security hardening: a
 * server-side 5000-character cap on scheduled-post content, enforced on
 * both POST /api/scheduled-posts and PATCH /api/scheduled-posts/[id]
 * (audit gap D6 — the composer's limit was advisory only).
 *
 * The route modules cannot be loaded by the plain Node runner (the `@/*`
 * alias), so the guarantees are pinned in two halves, like the other
 * suites:
 *
 *   - behavioural: the shared cap lives in src/lib/social/
 *     scheduledPostRequest.ts (contentOverLimit + the constants), so
 *     the boundary cases — 0, 1, 5000, 5001 characters, non-string and
 *     missing content — are exercised directly, including the
 *     never-throw requirement for non-string input;
 *   - wiring: source scans of both routes prove the check sits AFTER
 *     the existing rate limit and BEFORE any database statement, uses
 *     the one shared 400 message, and that every pre-existing
 *     validation, rate limit, identity/ownership rule and response is
 *     untouched.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  CONTENT_LIMIT_MESSAGE,
  MAX_POST_CONTENT_LENGTH,
  contentOverLimit,
} from "../src/lib/social/scheduledPostRequest.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

const POST_ROUTE = readFileSync(
  path.join(ROOT, "src", "app", "api", "scheduled-posts", "route.ts"),
  "utf8",
);
const ID_ROUTE = readFileSync(
  path.join(ROOT, "src", "app", "api", "scheduled-posts", "[id]", "route.ts"),
  "utf8",
);

const POST = POST_ROUTE.slice(POST_ROUTE.indexOf("export async function POST"));
const PATCH_AT = ID_ROUTE.indexOf("export async function PATCH");
const DELETE_AT = ID_ROUTE.indexOf("export async function DELETE");
const PATCH = ID_ROUTE.slice(PATCH_AT, DELETE_AT);
const DELETE_HANDLER = ID_ROUTE.slice(DELETE_AT);

/* --- behavioural: the shared cap ------------------------------------------ */

test("boundary: 0, 1 and 5000 characters pass; 5001 is over the cap", () => {
  assert.equal(MAX_POST_CONTENT_LENGTH, 5000, "the cap is exactly 5000");

  assert.equal(contentOverLimit(""), false, "0 characters is under the cap");
  assert.equal(contentOverLimit("a"), false, "1 character is under the cap");
  assert.equal(
    contentOverLimit("x".repeat(MAX_POST_CONTENT_LENGTH)),
    false,
    "exactly 5000 characters passes (inclusive cap)",
  );
  assert.equal(
    contentOverLimit("x".repeat(MAX_POST_CONTENT_LENGTH + 1)),
    true,
    "5001 characters is rejected",
  );
});

test("non-string and missing content never throw and never trip the cap", () => {
  const cases: unknown[] = [
    null,
    undefined,
    0,
    42,
    true,
    false,
    {},
    [],
    [1, 2, 3],
    () => "x",
    Symbol("content"),
  ];

  for (const value of cases) {
    const label = typeof value === "symbol" ? value.toString() : String(value);
    assert.doesNotThrow(
      () => contentOverLimit(value),
      `must not throw for ${label}`,
    );
    assert.equal(
      contentOverLimit(value),
      false,
      `${label} is not a string, so it is never "over the limit" here`,
    );
  }
});

test("the cap and its message are the single source both routes share", () => {
  assert.equal(MAX_POST_CONTENT_LENGTH, 5000);
  assert.equal(
    CONTENT_LIMIT_MESSAGE,
    "Content exceeds the maximum of 5000 characters",
    "clear, specific and honest about the number",
  );
  assert.ok(CONTENT_LIMIT_MESSAGE.includes("5000"), "the message names the cap");
});

/* --- wiring: both routes --------------------------------------------------- */

test("POST enforces the cap after its rate limit and before any database write", () => {
  assert.ok(
    POST_ROUTE.includes('from "@/lib/social/scheduledPostRequest"'),
    "shared validation lib imported",
  );
  assert.ok(POST.includes("contentOverLimit"), "cap check used");
  assert.ok(POST.includes("message: CONTENT_LIMIT_MESSAGE"), "shared 400 message used");

  const rateAt = POST.indexOf("limiter.check(");
  const capAt = POST.indexOf("contentOverLimit(");
  const sqlAt = POST.indexOf("sql`");

  assert.ok(rateAt >= 0, "the Task-7 rate limit is still there");
  assert.ok(capAt > rateAt, "rate limit still comes first (req 7)");
  assert.ok(sqlAt > capAt, "cap runs before every database statement (req 5)");
});

test("PATCH enforces the cap after its rate limit and before the UPDATE", () => {
  assert.ok(
    ID_ROUTE.includes('from "@/lib/social/scheduledPostRequest"'),
    "shared validation lib imported",
  );
  assert.ok(PATCH.includes("message: CONTENT_LIMIT_MESSAGE"), "shared 400 message used");

  const rateAt = PATCH.indexOf("limiter.check(");
  const capAt = PATCH.indexOf("contentOverLimit(");
  const sqlAt = PATCH.indexOf("sql`");

  assert.ok(rateAt >= 0, "the Task-8 rate limit is still there");
  assert.ok(capAt > rateAt, "rate limit still comes first (req 7)");
  assert.ok(sqlAt > capAt, "cap runs before the UPDATE (req 5)");

  // Every rate limit in the file survives Task 10 (req 7).
  assert.ok(ID_ROUTE.includes("deleteLimiter.check("), "Task-9 DELETE limiter untouched");
});

/* --- preservation (req 7 and req 9) ---------------------------------------- */

test("POST's existing validations, identity, ownership and responses are untouched", () => {
  const preserved = [
    "resolveUserId(request.headers)",
    '"Content is required"',
    '"A valid scheduled time is required"',
    '"Scheduled time must be in the future"',
    '"Invalid media URL"',
    '"Invalid social account ID"',
    '"Invalid JSON body"',
    "validateAccountSelection",
    "AND user_id",
    "status: 201",
    '"Failed to create post"',
  ];

  for (const marker of preserved) {
    assert.ok(POST.includes(marker), `POST must keep: ${marker}`);
  }
});

test("PATCH's existing validations, UUID and responses are untouched; status rejected", () => {
  const preserved = [
    "resolveUserId(request.headers)",
    "isUuid(id)",
    '"Invalid post ID"',
    '"Invalid content"',
    '"Invalid scheduled time"',
    '"Invalid media URL"',
    '"No fields provided for update"',
    "AND user_id = ${userId}",
    '"Post not found"',
    "status: 404",
    "{ success: true, post: result[0] }",
    '"Failed to update post"',
  ];

  for (const marker of preserved) {
    assert.ok(PATCH.includes(marker), `PATCH must keep: ${marker}`);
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

test("DELETE's guard and behaviour are untouched", () => {
  assert.ok(
    DELETE_HANDLER.includes("deleteLimiter.check("),
    "Task-9 DELETE limiter still first in DELETE",
  );
  assert.ok(
    DELETE_HANDLER.indexOf("deleteLimiter.check(") <
      DELETE_HANDLER.indexOf("await context.params"),
    "DELETE still checks before params resolution",
  );

  const preserved = [
    "resolveUserId(request.headers)",
    "isUuid(id)",
    '"Invalid post ID"',
    "AND user_id = ${userId}",
    '"Post not found"',
    '"Post deleted"',
    '"Failed to delete post"',
  ];
  for (const marker of preserved) {
    assert.ok(DELETE_HANDLER.includes(marker), `DELETE must keep: ${marker}`);
  }
});
