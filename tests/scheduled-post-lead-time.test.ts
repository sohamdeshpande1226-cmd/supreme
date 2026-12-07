/**
 * Tests for Task 13 of the social-scheduler security hardening:
 * a server-side minimum 60-second scheduling buffer on both write
 * paths — POST /api/scheduled-posts and PATCH /api/scheduled-posts/[id]
 * (audit gap D7: the server only rejected past times, while the
 * composer held the one-minute buffer client-side in schedulerLogic
 * MIN_LEAD_MS — client checks are advisory, so the server now enforces
 * the same 60_000 ms).
 *
 * The route modules cannot be loaded by the plain Node runner (the `@/*`
 * alias), so the guarantees are pinned in two halves, like the other
 * suites:
 *
 *   - behavioural: scheduleLeadError lives in src/lib/social/
 *     scheduledPostRequest.ts with an INJECTABLE nowMs (defaults to
 *     server time), so every boundary — past, exactly now, 1–59 999 ms
 *     ahead, exactly 60 000 ms, later — is asserted against a fixed
 *     clock with zero flake (req 10), plus malformed/non-string inputs
 *     that must never throw;
 *   - wiring: source scans of both routes prove the helper is called
 *     with SERVER time only (single argument — no client clock), sits
 *     after the existing date checks (their messages byte-identical)
 *     and before any database statement, with every earlier protection
 *     — rate limits, identity, ownership, UUID, content cap, media URL
 *     rules, DELETE — untouched (req 12).
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  MIN_SCHEDULE_LEAD_MS,
  SCHEDULE_LEAD_MESSAGE,
  scheduleLeadError,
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

/** Fixed clock — no test ever reads the wall clock (req 10). */
const NOW = 1_700_000_000_000;
const at = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();

/* --- boundary: exactly 60 seconds and later are accepted ------------------ */

test("exactly 60 seconds ahead and anything later is accepted", () => {
  assert.equal(MIN_SCHEDULE_LEAD_MS, 60_000, "the buffer is exactly 60 seconds");

  assert.equal(
    scheduleLeadError(at(60_000), NOW),
    null,
    "exactly 60 seconds ahead must pass (req 6)",
  );
  assert.equal(scheduleLeadError(at(60_001), NOW), null, "one ms over passes");
  assert.equal(scheduleLeadError(at(5 * 60_000), NOW), null, "five minutes passes");
  assert.equal(scheduleLeadError(at(86_400_000), NOW), null, "one day passes");
});

/* --- boundary: past, now and 1–59 seconds are rejected -------------------- */

test("past times, exactly now, and 1–59 seconds ahead are rejected", () => {
  const rejectedOffsets = [
    -86_400_000, // a day in the past
    -60_000, // a minute in the past
    -1, // one ms in the past
    0, // exactly now (req 5)
    1, // one ms ahead (req 5: 1–59 s class)
    30_000, // thirty seconds ahead
    59_999, // one ms short of the buffer
  ];

  for (const offset of rejectedOffsets) {
    assert.equal(
      scheduleLeadError(at(offset), NOW),
      SCHEDULE_LEAD_MESSAGE,
      `offset ${offset}ms must be rejected`,
    );
  }

  assert.equal(
    SCHEDULE_LEAD_MESSAGE,
    "Scheduled time must be at least 60 seconds in the future",
    "the new message names the number",
  );
});

/* --- safety: malformed and non-string input never throw ------------------- */

test("malformed and non-string scheduled_at are rejected without throwing", () => {
  const invalid: unknown[] = [
    "not-a-date",
    "",
    "2026-13-45T99:99:99Z",
    "tomorrow",
    42,
    null,
    undefined,
    {},
    [],
    true,
  ];

  for (const value of invalid) {
    const label = JSON.stringify(value) ?? String(value);
    assert.doesNotThrow(
      () => scheduleLeadError(value, NOW),
      `must not throw for ${label}`,
    );
    assert.equal(
      scheduleLeadError(value, NOW),
      SCHEDULE_LEAD_MESSAGE,
      `must reject ${label} (fail closed)`,
    );
  }
});

test("the default clock is server time — the single argument routes rely on", () => {
  // Called WITHOUT nowMs (as both routes do): it compares against
  // Date.now() at call time, never a client-provided instant.
  assert.equal(
    scheduleLeadError(new Date(Date.now() + 120_000).toISOString()),
    null,
    "two minutes AHEAD of real now passes",
  );
  assert.equal(
    scheduleLeadError(new Date(Date.now() + 30_000).toISOString()),
    SCHEDULE_LEAD_MESSAGE,
    "thirty seconds from real now is inside the buffer",
  );
});

/* --- route wiring: server clock, ordering, preserved messages ------------- */

test("POST applies the buffer after its date checks and before any DB write", () => {
  assert.ok(
    POST_ROUTE.includes('from "@/lib/social/scheduledPostRequest"'),
    "shared validation lib imported",
  );
  assert.ok(POST.includes("scheduleLeadError(scheduled_at)"), "helper used");

  const rateAt = POST.indexOf("limiter.check(");
  const malformedAt = POST.indexOf('"A valid scheduled time is required"');
  const futureAt = POST.indexOf('"Scheduled time must be in the future"');
  const leadAt = POST.indexOf("scheduleLeadError(scheduled_at)");
  const sqlAt = POST.indexOf("sql`");

  assert.ok(rateAt >= 0, "Task-7 rate limit still there");
  assert.ok(malformedAt > rateAt, "existing malformed-date check preserved");
  assert.ok(futureAt > malformedAt, "existing future-date check preserved");
  assert.ok(leadAt > futureAt, "buffer runs after both, catching 1–59 s");
  assert.ok(sqlAt > leadAt, "buffer before every database statement (req 9)");
  assert.ok(POST.includes("message: leadError"), "answers with the helper's message");

  // Server time only: the helper is called with ONE argument (its
  // Date.now() default) — no client clock anywhere in the handler.
  assert.equal(
    POST.split("scheduleLeadError(scheduled_at)").length - 1,
    1,
    "single call site",
  );
  assert.ok(
    !POST.includes("scheduleLeadError(scheduled_at,") &&
      !POST.includes("scheduleLeadError(scheduled_at ,"),
    "no second argument — server clock only (req 3)",
  );
});

test("PATCH applies the buffer after its date check and before the UPDATE", () => {
  assert.ok(PATCH.includes("scheduleLeadError(scheduled_at)"), "helper used");

  const rateAt = PATCH.indexOf("limiter.check(");
  const invalidAt = PATCH.indexOf('"Invalid scheduled time"');
  const leadAt = PATCH.indexOf("scheduleLeadError(scheduled_at)");
  const sqlAt = PATCH.indexOf("sql`");

  assert.ok(rateAt >= 0, "Task-8 rate limit still there");
  assert.ok(invalidAt > rateAt, "existing date message preserved");
  assert.ok(leadAt > invalidAt, "buffer runs after the existing check");
  assert.ok(sqlAt > leadAt, "buffer before the UPDATE (req 9)");
  assert.ok(
    PATCH.includes("if (scheduled_at !== undefined) {"),
    "absent scheduled_at still skips the buffer (field not provided)",
  );
  assert.ok(PATCH.includes("message: leadError"), "answers with the helper's message");
});

test("every earlier protection is untouched (req 12)", () => {
  // Rate limits: POST, PATCH and DELETE keep their own buckets.
  assert.ok(POST.includes("limiter.check("), "POST limiter intact");
  assert.ok(ID_ROUTE.includes("const limiter = createRateLimiter("), "PATCH limiter intact");
  assert.ok(ID_ROUTE.includes("deleteLimiter.check("), "DELETE limiter intact");

  // Content cap and media URL rules on both routes.
  assert.ok(POST.includes("contentOverLimit("), "POST content cap intact");
  assert.ok(PATCH.includes("contentOverLimit("), "PATCH content cap intact");
  assert.ok(POST.includes("mediaUrlError(media_url)"), "POST media rules intact");
  assert.ok(PATCH.includes("mediaUrlError(media_url)"), "PATCH media rules intact");
  assert.ok(POST.includes('"Invalid media URL"'), "POST media message intact");
  assert.ok(PATCH.includes('"Invalid media URL"'), "PATCH media message intact");

  // Identity, ownership, UUID (Task 14 replaced the status allow-list
  // with a blanket own-key rejection — pin updated forward).
  assert.ok(POST.includes("resolveUserId(request.headers)"), "POST identity intact");
  assert.ok(PATCH.includes("resolveUserId(request.headers)"), "PATCH identity intact");
  assert.ok(POST.includes("AND user_id"), "POST ownership intact");
  assert.ok(PATCH.includes("AND user_id = ${userId}"), "PATCH ownership intact");
  assert.ok(PATCH.includes("isUuid(id)"), "UUID validation intact");
  assert.ok(
    PATCH.includes("statusFieldError(body)"),
    "client status rejected at the door (Task 14)",
  );

  // DELETE never gained scheduling logic (it accepts no scheduled_at).
  assert.ok(!DELETE_HANDLER.includes("scheduleLeadError"));
  assert.ok(DELETE_HANDLER.includes("deleteLimiter.check("), "DELETE untouched");
});
