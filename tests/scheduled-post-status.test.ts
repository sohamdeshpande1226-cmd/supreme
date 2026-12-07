/**
 * Tests for Task 14 of the social-scheduler security hardening:
 * clients can never supply or change scheduled-post status (audit gap
 * D3 — PATCH used to accept pending/published/failed outright, letting
 * a client forge a row's state; POST silently dropped the key instead
 * of rejecting it).
 *
 * Two halves, like the other suites:
 *   - behavioural: statusFieldError lives in src/lib/social/
 *     scheduledPostRequest.ts and detects by OWN-PROPERTY PRESENCE —
 *     every value (pending, publishing, published, failed, unknown
 *     strings, null, numbers, objects, explicit undefined) is rejected
 *     identically, while a body that omits status passes through;
 *   - wiring: source scans of POST and PATCH prove the guard sits
 *     after body parsing and before every database statement, that the
 *     INSERT still takes no status column (server default) and the
 *     UPDATE no longer writes status at all — with every earlier
 *     protection (rate limits, identity, ownership, UUID, content cap,
 *     media URL rules, 60-second buffer) and DELETE untouched.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  STATUS_FORBIDDEN_MESSAGE,
  statusFieldError,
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

/* --- behaviour: own-key detection, value-agnostic ------------------------ */

test("any body carrying its own status key is rejected, whatever the value", () => {
  assert.equal(
    STATUS_FORBIDDEN_MESSAGE,
    "Status cannot be supplied by the client",
    "one clear, consistent message for both routes (req 5)",
  );

  const forbidden: unknown[] = [
    { status: "pending" },
    { status: "publishing" },
    { status: "published" },
    { status: "failed" },
    { status: "bogus" },
    { status: "" },
    { status: null },
    { status: 42 },
    { status: {} },
    { status: [] },
    { status: true },
    { content: "x", status: "published" }, // alongside otherwise-valid fields
  ];

  for (const body of forbidden) {
    assert.equal(
      statusFieldError(body),
      STATUS_FORBIDDEN_MESSAGE,
      `must reject ${JSON.stringify(body)}`,
    );
  }

  // Own-property presence, never value (req 4): even an explicit
  // undefined trips the guard.
  const explicit: Record<string, unknown> = { status: undefined };
  assert.equal(statusFieldError(explicit), STATUS_FORBIDDEN_MESSAGE);
});

test("a body that omits status passes through untouched (req 9)", () => {
  const allowed: unknown[] = [
    {},
    { content: "hello" },
    { content: "x", scheduled_at: "2027-01-01T00:00:00.000Z" },
    { scheduled_at: "2027-01-01T00:00:00.000Z", media_url: null },
    { content: "x", social_account_id: "11111111-2222-3333-4444-555555555555" },
    null, // POST accepts a null body (`body ?? {}`) — no status key on it
    undefined,
    42,
    "not-an-object",
    true,
    [],
  ];

  for (const body of allowed) {
    assert.equal(
      statusFieldError(body),
      null,
      `must allow ${String(JSON.stringify(body))}`,
    );
  }
});

/* --- wiring: POST -------------------------------------------------------- */

test("POST rejects client status before any database statement (req 6)", () => {
  assert.ok(POST.includes("statusFieldError(body)"), "guard present");

  const rateAt = POST.indexOf("limiter.check(");
  const jsonAt = POST.indexOf("await request.json()");
  const guardAt = POST.indexOf("statusFieldError(body)");
  const sqlAt = POST.indexOf("sql`");

  assert.ok(rateAt >= 0 && rateAt < jsonAt, "rate limit still first");
  assert.ok(guardAt > jsonAt, "guard runs on the parsed body");
  assert.ok(sqlAt > guardAt, "guard before the ownership lookup and INSERT");
  assert.ok(POST.includes("message: statusError"), "answers with the shared message");
  assert.equal(
    POST.split("statusFieldError(body)").length - 1,
    1,
    "single guard call site",
  );
});

test("POST still assigns its initial status server-side (req 7)", () => {
  const insertStart = POST.indexOf("INSERT INTO scheduled_posts");
  const insert = POST.slice(insertStart, POST.indexOf("RETURNING *", insertStart));

  assert.ok(
    insert.includes("(user_id, content, media_url, scheduled_at, social_account_id)"),
    "INSERT columns unchanged — no status column, the column default assigns it",
  );
  assert.ok(
    !insert.includes("status"),
    "the INSERT can never carry a client-influenced status",
  );
});

/* --- wiring: PATCH ------------------------------------------------------- */

test("PATCH rejects client status before the UPDATE (req 6)", () => {
  assert.ok(PATCH.includes("statusFieldError(body)"), "guard present");

  const rateAt = PATCH.indexOf("limiter.check(");
  const jsonAt = PATCH.indexOf("await request.json()");
  const guardAt = PATCH.indexOf("statusFieldError(body)");
  const sqlAt = PATCH.indexOf("sql`");

  assert.ok(rateAt >= 0 && rateAt < jsonAt, "rate limit still first");
  assert.ok(guardAt > jsonAt, "guard runs on the parsed body");
  assert.ok(sqlAt > guardAt, "guard before the UPDATE");
  assert.ok(PATCH.includes("message: statusError"), "answers with the shared message");
  assert.equal(
    PATCH.split("statusFieldError(body)").length - 1,
    1,
    "single guard call site",
  );
});

test("PATCH can no longer read or write status at all (D3 closed)", () => {
  // The old per-value allow-list and its message are gone BY DESIGN.
  assert.ok(!PATCH.includes('"Invalid post status"'), "old message gone");
  assert.ok(!PATCH.includes('["pending", "published", "failed"]'), "old allow-list gone");
  assert.ok(!PATCH.includes("status = COALESCE"), "UPDATE never writes status");

  // The destructure no longer pulls status, and the no-fields check no
  // longer counts it (a status-only body is caught by the guard first).
  assert.ok(
    PATCH.includes("const { content, scheduled_at, media_url } = body;"),
    "status removed from the destructure",
  );
  assert.ok(
    PATCH.includes("![content, scheduled_at, media_url].some("),
    "no-fields check counts only updatable fields",
  );
});

/* --- preservation (req 11 and 12) ---------------------------------------- */

test("every earlier protection is untouched (req 11)", () => {
  // Rate limits across all three write paths.
  assert.ok(POST.includes("limiter.check("), "POST limiter intact");
  assert.ok(PATCH.includes("limiter.check("), "PATCH limiter intact");
  assert.ok(ID_ROUTE.includes("deleteLimiter.check("), "DELETE limiter intact");

  // Identity, ownership, UUID.
  assert.ok(POST.includes("resolveUserId(request.headers)"), "POST identity intact");
  assert.ok(PATCH.includes("resolveUserId(request.headers)"), "PATCH identity intact");
  assert.ok(POST.includes("AND user_id"), "POST ownership intact");
  assert.ok(PATCH.includes("AND user_id = ${userId}"), "PATCH ownership intact");
  assert.ok(PATCH.includes("isUuid(id)"), "UUID validation intact");

  // Content cap, media URL rules and the 60-second buffer on both routes.
  assert.ok(POST.includes("contentOverLimit("), "POST content cap intact");
  assert.ok(PATCH.includes("contentOverLimit("), "PATCH content cap intact");
  assert.ok(POST.includes("mediaUrlError(media_url)"), "POST media rules intact");
  assert.ok(PATCH.includes("mediaUrlError(media_url)"), "PATCH media rules intact");
  assert.ok(POST.includes("scheduleLeadError(scheduled_at)"), "POST buffer intact");
  assert.ok(PATCH.includes("scheduleLeadError(scheduled_at)"), "PATCH buffer intact");

  // Preserved response messages.
  assert.ok(POST.includes('"Content is required"'), "POST content message intact");
  assert.ok(
    POST.includes('"A valid scheduled time is required"'),
    "POST date message intact",
  );
  assert.ok(PATCH.includes('"Invalid scheduled time"'), "PATCH date message intact");
  assert.ok(
    PATCH.includes('"No fields provided for update"'),
    "no-fields message intact",
  );
});

test("DELETE stays untouched and status-free (req 12)", () => {
  assert.ok(DELETE_HANDLER.includes("deleteLimiter.check("), "DELETE limiter intact");
  assert.ok(!DELETE_HANDLER.includes("statusFieldError"), "DELETE takes no body");
  assert.ok(!DELETE_HANDLER.includes("SET status"), "DELETE never writes status");
});
