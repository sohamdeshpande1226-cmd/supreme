/**
 * Tests for Task 16 — strict request-body validation on BOTH write
 * routes (POST /api/scheduled-posts and PATCH /api/scheduled-posts/
 * [id]): a scheduled-post write only ever accepts a JSON OBJECT body.
 * null, arrays, strings, numbers and booleans are rejected with a 400
 * before any field-level validation and before any database statement.
 *
 * Two halves, like the other suites:
 *   - behavioural: invalidBodyShape lives in src/lib/social/
 *     scheduledPostRequest.ts and is the ONE shared gate both routes
 *     call — the six shapes a request body can take are verdicted here,
 *     driven through real JSON.parse so the exact parse path the routes
 *     use is what gets tested;
 *   - wiring: source scans of POST and PATCH prove the gate runs right
 *     after body parsing, before the Task-14 status guard and before
 *     any SQL, answering 400 with the byte-identical message both
 *     routes have always answered with — plus preservation of every
 *     earlier protection (rate limits, identity, ownership, UUID,
 *     field validators, response messages) and DELETE untouched.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { invalidBodyShape } from "../src/lib/social/scheduledPostRequest.ts";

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

/** The six body shapes a JSON request can carry (req 6), as JSON text. */
const SIX_SHAPES: Array<{ name: string; json: string; invalid: boolean }> = [
  { name: "null", json: "null", invalid: true },
  { name: "array", json: '[{"a":1}]', invalid: true },
  { name: "string", json: '"hello"', invalid: true },
  { name: "number", json: "42", invalid: true },
  { name: "boolean", json: "true", invalid: true },
  {
    name: "valid object",
    json: '{"content":"hello","scheduled_at":"2027-01-01T00:00:00.000Z"}',
    invalid: false,
  },
];

/* --- behaviour: the shared shape gate ------------------------------------ */

test("all six request-body shapes verdict correctly through the real JSON parse", () => {
  for (const shape of SIX_SHAPES) {
    const parsed: unknown = JSON.parse(shape.json);
    assert.equal(
      invalidBodyShape(parsed),
      shape.invalid,
      `${shape.name} (${shape.json}) must be ${
        shape.invalid ? "rejected with a 400" : "accepted"
      }`,
    );
  }
});

test("the gate never throws, rejects every non-object and accepts every object", () => {
  const rejected: unknown[] = [
    null,
    undefined, // never produced by JSON.parse; rejected defensively anyway
    [],
    ["a", 1],
    "",
    "not-an-object",
    0,
    -42,
    true,
    false,
  ];

  for (const body of rejected) {
    assert.equal(
      invalidBodyShape(body),
      true,
      `must reject ${String(JSON.stringify(body))} (${typeof body})`,
    );
  }

  const accepted: unknown[] = [
    {},
    { content: "hello" },
    {
      content: "x",
      media_url: null,
      social_account_id: "11111111-2222-3333-4444-555555555555",
    },
    // Shape-only responsibility: status content belongs to the Task-14
    // guard, which runs AFTER this gate on both routes.
    { status: "pending" },
  ];

  for (const body of accepted) {
    assert.equal(invalidBodyShape(body), false, `must accept ${JSON.stringify(body)}`);
  }
});

/* --- wiring: POST -------------------------------------------------------- */

test("POST gates the whole body right after parsing, before every field check and SQL (req 4)", () => {
  assert.ok(POST.includes("invalidBodyShape(body)"), "shared gate present");

  const jsonAt = POST.indexOf("await request.json()");
  const gateAt = POST.indexOf("invalidBodyShape(body)");
  const statusAt = POST.indexOf("statusFieldError(body)");
  const sqlAt = POST.indexOf("sql`");

  assert.ok(jsonAt >= 0 && gateAt > jsonAt, "gate runs on the parsed body");
  assert.ok(statusAt > gateAt, "the status guard and field checks come after the gate");
  assert.ok(sqlAt > gateAt, "before the ownership lookup and INSERT");
  assert.equal(
    POST.split("invalidBodyShape(body)").length - 1,
    1,
    "single gate call site",
  );

  const gateBlock = POST.slice(gateAt, sqlAt);
  assert.ok(
    gateBlock.includes('"Invalid request body"'),
    "answers with the same message PATCH always answered with",
  );
  assert.ok(gateBlock.includes("status: 400"), "answers 400 for every invalid shape");
});

/* --- wiring: PATCH ------------------------------------------------------- */

test("PATCH gates the whole body with the same shared predicate before the UPDATE (req 4)", () => {
  assert.ok(PATCH.includes("invalidBodyShape(body)"), "shared gate present");

  const jsonAt = PATCH.indexOf("await request.json()");
  const gateAt = PATCH.indexOf("invalidBodyShape(body)");
  const statusAt = PATCH.indexOf("statusFieldError(body)");
  const sqlAt = PATCH.indexOf("sql`");

  assert.ok(jsonAt >= 0 && gateAt > jsonAt, "gate runs on the parsed body");
  assert.ok(statusAt > gateAt, "the status guard and field checks come after the gate");
  assert.ok(sqlAt > gateAt, "before the UPDATE");
  assert.equal(
    PATCH.split("invalidBodyShape(body)").length - 1,
    1,
    "single gate call site",
  );

  const gateBlock = PATCH.slice(gateAt, sqlAt);
  assert.ok(
    gateBlock.includes('"Invalid request body"'),
    "the preserved message: same 400 text as before the refactor",
  );
  assert.ok(gateBlock.includes("status: 400"), "answers 400 for every invalid shape");
});

/* --- preservation: earlier protections untouched -------------------------- */

test("POST keeps every earlier protection, message and response (req 5)", () => {
  // Parse guard first: malformed JSON still fails before the shape gate.
  assert.ok(POST.includes('"Invalid JSON body"'), "POST parse message intact");

  // Field validators and their order anchors.
  assert.ok(POST.includes("statusFieldError(body)"), "Task-14 status guard intact");
  assert.ok(POST.includes("contentOverLimit("), "Task-10 content cap intact");
  assert.ok(POST.includes("mediaUrlError(media_url)"), "Task-11/12 media rules intact");
  assert.ok(POST.includes("scheduleLeadError(scheduled_at)"), "Task-13 buffer intact");
  assert.ok(
    POST.includes("validateAccountSelection"),
    "ownership/platform gate intact",
  );

  // POST's field-level destructure stays byte-identical (pinned by the
  // cross-user suite as well) — the shape gate sits in front of it.
  assert.ok(
    POST.includes(
      "const { content, media_url, scheduled_at, social_account_id } = body ?? {};",
    ),
    "POST destructure untouched",
  );

  // Rate limit, identity, ownership, messages, responses.
  assert.ok(POST.includes("limiter.check("), "POST limiter intact");
  assert.ok(POST.includes("resolveUserId(request.headers)"), "POST identity intact");
  assert.ok(POST.includes("AND user_id"), "POST ownership intact");
  assert.ok(POST.includes('"Content is required"'), "content message intact");
  assert.ok(
    POST.includes('"A valid scheduled time is required"'),
    "date message intact",
  );
  assert.ok(POST.includes('"Invalid social account ID"'), "UUID message intact");
  assert.ok(POST.includes("status: 201"), "success response intact");
  assert.ok(POST.includes('"Failed to create post"'), "500 message intact");
});

test("PATCH keeps every earlier protection, and DELETE stays untouched (req 5)", () => {
  // Parse guard first: malformed JSON still fails before the shape gate.
  assert.ok(PATCH.includes('"Invalid JSON body"'), "PATCH parse message intact");

  // ONE implementation of the shape rule: PATCH's old private predicate
  // is gone and POST never grows its own copy.
  assert.ok(
    !PATCH.includes('typeof body !== "object"'),
    "PATCH uses the shared gate, not a private duplicate",
  );

  // Field validators and their order anchors.
  assert.ok(PATCH.includes("statusFieldError(body)"), "Task-14 status guard intact");
  assert.ok(PATCH.includes("contentOverLimit("), "Task-10 content cap intact");
  assert.ok(PATCH.includes("mediaUrlError(media_url)"), "Task-11/12 media rules intact");
  assert.ok(PATCH.includes("scheduleLeadError(scheduled_at)"), "Task-13 buffer intact");
  assert.ok(
    PATCH.includes("const { content, scheduled_at, media_url } = body;"),
    "PATCH destructure untouched",
  );
  assert.ok(
    PATCH.includes("![content, scheduled_at, media_url].some("),
    "no-fields check intact",
  );

  // Rate limits (PATCH + DELETE), identity, UUID, ownership, messages.
  assert.ok(PATCH.includes("limiter.check("), "PATCH limiter intact");
  assert.ok(ID_ROUTE.includes("deleteLimiter.check("), "DELETE limiter intact");
  assert.ok(
    PATCH.includes("resolveUserId(request.headers)"),
    "PATCH identity intact",
  );
  assert.ok(PATCH.includes("isUuid(id)"), "UUID validation intact");
  assert.ok(PATCH.includes("AND user_id = ${userId}"), "PATCH ownership intact");
  assert.ok(PATCH.includes('"Invalid content"'), "content message intact");
  assert.ok(PATCH.includes('"Invalid scheduled time"'), "date message intact");
  assert.ok(
    PATCH.includes('"No fields provided for update"'),
    "no-fields message intact",
  );
  assert.ok(PATCH.includes("{ success: true, post: result[0] }"), "204 body intact");
  assert.ok(PATCH.includes('"Failed to update post"'), "500 message intact");

  // DELETE takes no body — the shape gate belongs to the write paths only.
  assert.ok(!DELETE_HANDLER.includes("invalidBodyShape"), "DELETE takes no body");
  assert.ok(!DELETE_HANDLER.includes("request.json()"), "DELETE parses no body");
});
