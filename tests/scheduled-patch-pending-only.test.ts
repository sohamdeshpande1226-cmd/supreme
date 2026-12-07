/**
 * Tests for Task 16, requirement 4 — pending-only editing on
 * PATCH /api/scheduled-posts/[id].
 *
 * The UPDATE carries `AND status = 'pending'` in its own WHERE clause, so
 * the editability gate is ATOMIC with the write: there is no check-then-
 * update window in which the cron tick could flip the status. When the
 * conditional UPDATE matches nothing, a second ownership-scoped lookup
 * classifies the miss:
 *
 *   - row exists FOR THIS USER but is no longer pending -> 409 with the
 *     dedicated message (publishing / published / failed are immutable);
 *   - row missing OR belonging to someone else        -> the SAME
 *     indistinguishable 404 as before (ownership oracle stays closed).
 *
 * The route modules cannot be loaded by the plain Node runner (the `@/*`
 * alias), so both halves are pinned by source scan — including that the
 * Task 14 own-key status guard still runs before any SQL (clients can
 * never supply status at all) and that DELETE is untouched.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

const ID_ROUTE = readFileSync(
  path.join(ROOT, "src", "app", "api", "scheduled-posts", "[id]", "route.ts"),
  "utf8",
);

const PATCH_AT = ID_ROUTE.indexOf("export async function PATCH");
const DELETE_AT = ID_ROUTE.indexOf("export async function DELETE");
const PATCH = ID_ROUTE.slice(PATCH_AT, DELETE_AT);
const DELETE_HANDLER = ID_ROUTE.slice(DELETE_AT);

/** The PATCH handler's single UPDATE statement, from `sql\`` to its end. */
const UPDATE_AT = PATCH.indexOf("sql`");
const UPDATE = PATCH.slice(
  UPDATE_AT,
  PATCH.indexOf("`;", UPDATE_AT) + 2,
);

/* --- The atomic gate ------------------------------------------------------ */

test("the editability gate lives INSIDE the UPDATE's WHERE clause (atomic)", () => {
  assert.ok(UPDATE_AT >= 0, "PATCH still issues its UPDATE");
  assert.ok(
    UPDATE.includes("AND status = 'pending'"),
    "UPDATE only matches rows that are still pending",
  );

  const ownershipAt = UPDATE.indexOf("AND user_id = ${userId}");
  const statusAt = UPDATE.indexOf("AND status = 'pending'");
  const returningAt = UPDATE.indexOf("RETURNING *");

  assert.ok(ownershipAt >= 0, "ownership gate unchanged, inside the same statement");
  assert.ok(
    statusAt > ownershipAt,
    "status gate follows ownership in the same WHERE",
  );
  assert.ok(
    returningAt > statusAt,
    "both gates run before RETURNING — no partial match is possible",
  );
  assert.ok(
    !UPDATE.includes("status = COALESCE"),
    "the UPDATE never writes a client-influenced status (Task 14)",
  );
});

/* --- Classification of a missed UPDATE ------------------------------------ */

test("a missed UPDATE is classified: owned-but-not-pending is 409, everything else is the identical 404", () => {
  const missedAt = PATCH.indexOf("if (result.length === 0) {");
  assert.ok(missedAt >= 0, "the miss branch exists");

  const branch = PATCH.slice(missedAt);

  // 1. The classification lookup is ownership-scoped (no oracle).
  assert.ok(
    branch.includes("SELECT id"),
    "a second lookup classifies the miss",
  );
  assert.ok(
    branch.includes("AND user_id = ${userId}"),
    "the classification lookup keeps the ownership gate",
  );

  // 2. Owned + still-just-not-pending -> dedicated 409.
  assert.ok(
    PATCH.includes('"Only pending posts can be edited"'),
    "clear, honest message for publishing/published/failed rows",
  );
  assert.ok(PATCH.includes("status: 409"), "Conflict status for a non-editable row");

  // 3. Unknown id AND foreign id -> byte-identical 404, AFTER the 409 branch.
  assert.ok(PATCH.includes('"Post not found"'), "404 message preserved");
  assert.ok(PATCH.includes("status: 404"), "404 status preserved");
  assert.ok(
    PATCH.indexOf("Only pending posts can be edited") <
      PATCH.indexOf('"Post not found"'),
    "409 is decided first; the 404 stays the fallback for missing/foreign rows",
  );

  // Both the UPDATE and the classification lookup scope by user.
  const ownershipHits = PATCH.split("AND user_id = ${userId}").length - 1;
  assert.ok(
    ownershipHits >= 2,
    "ownership is enforced in the UPDATE AND in the classification lookup",
  );
});

/* --- Ordering: guard -> validations -> gated UPDATE ------------------------ */

test("the pending gate sits after every validation and the Task-14 status guard", () => {
  const rateAt = PATCH.indexOf("limiter.check(");
  const identityAt = PATCH.indexOf("resolveUserId(request.headers)");
  const uuidAt = PATCH.indexOf("isUuid(id)");
  const jsonAt = PATCH.indexOf("await request.json()");
  const statusGuardAt = PATCH.indexOf("statusFieldError(body)");
  const leadAt = PATCH.indexOf("scheduleLeadError(scheduled_at)");
  const mediaAt = PATCH.indexOf("mediaUrlError(media_url)");
  const noFieldsAt = PATCH.indexOf('"No fields provided for update"');
  const updateAt = PATCH.indexOf("sql`");

  assert.ok(rateAt >= 0 && rateAt < identityAt, "rate limit first");
  assert.ok(identityAt < uuidAt && uuidAt < jsonAt, "identity, uuid, then body");
  assert.ok(
    statusGuardAt > jsonAt && statusGuardAt < updateAt,
    "Task-14 own-key status guard still runs before any SQL",
  );
  assert.ok(leadAt > statusGuardAt, "Task-13 buffer preserved, after the status guard");
  assert.ok(mediaAt > leadAt, "Task-11/12 media rules preserved");
  assert.ok(noFieldsAt > mediaAt, "no-fields check preserved, after media");
  assert.ok(updateAt > noFieldsAt, "the gated UPDATE comes last");
  assert.equal(
    PATCH.split("statusFieldError(body)").length - 1,
    1,
    "single status guard call site (clients can never supply status)",
  );
  assert.ok(
    PATCH.includes("const { content, scheduled_at, media_url } = body;"),
    "destructure still excludes status (Task 14)",
  );
});

test("preserved PATCH behaviour: messages, UUID, content and media limits", () => {
  const markers = [
    '"Invalid post ID"',
    '"Invalid JSON body"',
    '"Invalid request body"',
    '"Invalid content"',
    '"Invalid scheduled time"',
    "message: leadError",
    '"Invalid media URL"',
    '"No fields provided for update"',
    "isUuid(id)",
    "contentOverLimit(",
    "mediaUrlError(media_url)",
    "scheduleLeadError(scheduled_at)",
    "{ success: true, post: result[0] }",
    '"Failed to update post"',
    "status: 500",
  ];

  for (const marker of markers) {
    assert.ok(PATCH.includes(marker), `PATCH must keep: ${marker}`);
  }
});

/* --- Requirement: DELETE untouched ---------------------------------------- */

test("DELETE is untouched: no pending gate, no 409, own limiter intact", () => {
  assert.ok(DELETE_HANDLER.includes("deleteLimiter.check("), "DELETE limiter intact");
  assert.ok(
    !DELETE_HANDLER.includes("AND status = 'pending'"),
    "deletion is not restricted by status (unchanged behaviour)",
  );
  assert.ok(
    !DELETE_HANDLER.includes("Only pending posts can be edited"),
    "DELETE never answers 409",
  );
  assert.ok(
    !DELETE_HANDLER.includes("status: 409"),
    "DELETE keeps its 404-only semantics",
  );
  assert.ok(
    !DELETE_HANDLER.includes("statusFieldError"),
    "DELETE still takes no body",
  );
  assert.ok(DELETE_HANDLER.includes('"Post not found"'), "DELETE 404 preserved");
  assert.ok(DELETE_HANDLER.includes("status: 404"), "DELETE 404 status preserved");
});
