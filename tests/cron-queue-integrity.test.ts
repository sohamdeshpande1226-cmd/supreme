/**
 * Tests for Task 16, requirements 1 and 2 (audit findings AUD-003 and
 * AUD-005) — cron due-queue integrity.
 *
 *   AUD-003: due MEDIA rows are excluded from the text tick's candidate
 *   query at the SQL level and are skip-logged through their own
 *   BOUNDED query (with a NOT EXISTS filter so the scan makes progress),
 *   so a media backlog can never consume the text window's LIMIT slots.
 *   Behaviour lives in tests/publish-logic.test.ts; this file pins the
 *   SQL contracts and the wiring the pure tests cannot see.
 *
 *   AUD-005: the atomic claim rechecks `scheduled_at <= now` inside the
 *   same UPDATE, so a post rescheduled into the future during a tick's
 *   due->claim window is not claimed and never publishes.
 *
 * Also pins (verification, Task 16 req): cron authentication is
 * unchanged (authoriseCron runs first, nothing else executes before
 * it), and the Task 13 / Task 14 guards on both scheduled-post write
 * routes are still intact.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

const read = (...segments: string[]) =>
  readFileSync(path.join(ROOT, ...segments), "utf8");

const DB_POSTS = read("src", "lib", "db", "scheduled-posts.ts");
const PUBLISH_LOGIC = read("src", "lib", "social", "publishLogic.ts");
const CRON_ROUTE = read("src", "app", "api", "cron", "publish", "route.ts");
const POST_ROUTE = read("src", "app", "api", "scheduled-posts", "route.ts");
const ID_ROUTE = read("src", "app", "api", "scheduled-posts", "[id]", "route.ts");

/** The three function bodies this task changed, extracted by name. */
function bodyOf(source: string, header: string): string {
  const start = source.indexOf(header);
  assert.ok(start >= 0, `must contain: ${header}`);

  // Function bodies end at the next top-level `export` (or EOF).
  const rest = source.slice(start + header.length);
  const next = rest.search(/\nexport /);

  return next === -1 ? rest : rest.slice(0, next);
}

const DUE_TEXT_BODY = bodyOf(
  DB_POSTS,
  "export async function getDueScheduledPosts",
);
const DUE_MEDIA_BODY = bodyOf(
  DB_POSTS,
  "export async function getDueMediaPosts",
);
const CLAIM_BODY = bodyOf(DB_POSTS, "export async function claimScheduledPost");
const TICK_BODY = bodyOf(PUBLISH_LOGIC, "export async function runPublishTick");

/* --- Requirement 1: AUD-003, media can never consume text slots ---------- */

test("AUD-003: the text candidate query excludes media rows at the SQL level", () => {
  assert.ok(
    DUE_TEXT_BODY.includes("AND media_url IS NULL"),
    "text window returns only text posts",
  );
  assert.ok(DUE_TEXT_BODY.includes("status = 'pending'"), "still pending-only");
  assert.ok(
    DUE_TEXT_BODY.includes("LIMIT ${limit}"),
    "still bounded by the tick's LIMIT",
  );
  assert.ok(
    !DUE_TEXT_BODY.includes("media_url IS NOT NULL"),
    "media rows are not fetched here at all",
  );
});

test("AUD-003: skipped-media logging lives in its own bounded query", () => {
  assert.ok(
    DUE_MEDIA_BODY.includes("media_url IS NOT NULL"),
    "the dedicated query targets media rows",
  );
  assert.ok(
    DUE_MEDIA_BODY.includes("LIMIT ${limit}"),
    "the scan is strictly bounded (separate bound, never the text LIMIT)",
  );
  assert.ok(
    DUE_MEDIA_BODY.includes("AND NOT EXISTS ("),
    "rows already skip-logged drop out, so every tick logs the NEXT batch",
  );
  assert.ok(
    DUE_MEDIA_BODY.includes("status = 'skipped'"),
    "the dedup looks for exactly the media skip log",
  );
  assert.ok(
    DUE_MEDIA_BODY.includes("AND scheduled_at <= ${now.toISOString()}"),
    "only due media rows are scanned",
  );
  assert.ok(
    DUE_MEDIA_BODY.includes("status = 'pending'"),
    "published/failed media rows are never re-logged",
  );
});

test("AUD-003: the tick runs the media phase through its own dep, before the text window", () => {
  assert.ok(
    TICK_BODY.includes(
      "await deps.getDueMediaPosts(now, MEDIA_SKIP_SCAN_LIMIT)",
    ),
    "media phase calls the separate bounded dep",
  );

  const mediaAt = TICK_BODY.indexOf("deps.getDueMediaPosts(");
  const textAt = TICK_BODY.indexOf("deps.getDuePosts(");

  assert.ok(mediaAt >= 0 && textAt >= 0, "both phases present");
  assert.ok(mediaAt < textAt, "media phase runs before the text window");

  assert.ok(
    !TICK_BODY.includes("if (post.media_url)"),
    "the old in-loop media branch is gone — logging was MOVED, not duplicated",
  );
  assert.ok(
    TICK_BODY.includes("deps.claimPost(post.id, now)"),
    "text claims still happen, with the tick's clock",
  );

  // The two bounds stay independent: media can never widen the text LIMIT.
  assert.ok(
    PUBLISH_LOGIC.includes("export const MAX_POSTS_PER_TICK = 10"),
    "text window unchanged",
  );
  assert.ok(
    PUBLISH_LOGIC.includes("export const MEDIA_SKIP_SCAN_LIMIT = 20"),
    "media scan has its own bound",
  );
  assert.ok(
    !PUBLISH_LOGIC.includes("MEDIA_SKIP_SCAN_LIMIT = MAX_POSTS_PER_TICK"),
    "the bounds are deliberately separate constants",
  );
});

test("AUD-003: the cron route wires the new dep alongside the unchanged text dep", () => {
  assert.ok(
    CRON_ROUTE.includes("getDueMediaPosts: async (now, limit)"),
    "buildDeps provides getDueMediaPosts",
  );
  assert.ok(
    CRON_ROUTE.includes("getDueScheduledPosts(now, limit)"),
    "text dep unchanged",
  );
  assert.ok(
    CRON_ROUTE.includes("getDueMediaPosts(now, limit)"),
    "media dep forwards now and limit",
  );
});

/* --- Requirement 2: AUD-005, claim rechecks the schedule ----------------- */

test("AUD-005: the atomic claim rechecks scheduled_at <= now in the same UPDATE", () => {
  assert.ok(
    CLAIM_BODY.includes("(id: string, now: Date)"),
    "claimScheduledPost now takes the tick's clock",
  );
  assert.ok(
    CLAIM_BODY.includes("AND scheduled_at <= ${now.toISOString()}"),
    "the WHERE clause rechecks the schedule atomically with the flip",
  );
  assert.ok(
    CLAIM_BODY.includes("AND status = 'pending'"),
    "duplicate prevention predicate unchanged",
  );
  assert.ok(
    CLAIM_BODY.includes("SET status = 'publishing'"),
    "still the pending -> publishing flip",
  );

  // Order inside the statement: both predicates must guard the same UPDATE.
  const statusAt = CLAIM_BODY.indexOf("AND status = 'pending'");
  const scheduleAt = CLAIM_BODY.indexOf("AND scheduled_at <=");
  const returningAt = CLAIM_BODY.indexOf("RETURNING *");

  assert.ok(statusAt >= 0 && scheduleAt > statusAt, "schedule recheck follows the status gate");
  assert.ok(returningAt > scheduleAt, "both before RETURNING");
});

test("AUD-005: the cron route forwards the tick clock into the claim", () => {
  assert.ok(
    CRON_ROUTE.includes("claimPost: async (id, now)"),
    "buildDeps claimPost accepts the clock",
  );
  assert.ok(
    CRON_ROUTE.includes("claimScheduledPost(id, now)"),
    "the clock reaches the SQL",
  );
});

/* --- Verification: cron auth unchanged + Task 13/14 intact --------------- */

test("cron authentication is unchanged and still runs before anything else", () => {
  const authAt = CRON_ROUTE.indexOf("authoriseCron(");
  const tickAt = CRON_ROUTE.indexOf("runPublishTick(");

  assert.ok(authAt >= 0, "authoriseCron present");
  assert.ok(tickAt > authAt, "auth check strictly before the tick");
  assert.ok(
    CRON_ROUTE.includes("process.env.CRON_SECRET"),
    "secret still read server-side only",
  );
  assert.ok(
    PUBLISH_LOGIC.includes("timingSafeEqual"),
    "constant-time comparison untouched",
  );
  assert.ok(
    PUBLISH_LOGIC.includes("status: 503"),
    "fail-closed when the secret is unset",
  );
});

test("Task 13 and Task 14 protections remain intact on both write routes", () => {
  const post = POST_ROUTE.slice(POST_ROUTE.indexOf("export async function POST"));
  const patchAt = ID_ROUTE.indexOf("export async function PATCH");
  const deleteAt = ID_ROUTE.indexOf("export async function DELETE");
  const patch = ID_ROUTE.slice(patchAt, deleteAt);

  // Task 13: 60-second scheduling buffer, server clock only.
  assert.ok(post.includes("scheduleLeadError(scheduled_at)"), "POST buffer intact");
  assert.ok(patch.includes("scheduleLeadError(scheduled_at)"), "PATCH buffer intact");
  assert.ok(post.includes('"Scheduled time must be in the future"'), "POST date message intact");
  assert.ok(patch.includes('"Invalid scheduled time"'), "PATCH date message intact");

  // Task 14: clients can never supply status — own-key guard before SQL.
  assert.ok(post.includes("statusFieldError(body)"), "POST status guard intact");
  assert.ok(patch.includes("statusFieldError(body)"), "PATCH status guard intact");
  assert.ok(post.includes("message: statusError"), "POST shared status message intact");
  assert.ok(patch.includes("message: statusError"), "PATCH shared status message intact");
  assert.ok(
    !patch.includes('["pending", "published", "failed"]'),
    "client status allow-list stays gone",
  );
  assert.ok(
    patch.indexOf("statusFieldError(body)") < patch.indexOf("sql`"),
    "status guard still runs before the UPDATE",
  );
});
