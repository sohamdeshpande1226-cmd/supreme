/**
 * Tests for the scheduled-post account gate (validateAccountSelection).
 *
 * The rules that keep scheduling honest and safe:
 *   - only a Facebook account may be attached to a new post — Instagram
 *     is connection-only until Instagram publishing exists, and the
 *     server enforces this even if a client bypasses the composer;
 *   - an id that is not owned by the caller (or does not exist) and an
 *     unknown id are answered with ONE indistinguishable message, so
 *     foreign account ids cannot be probed.
 *
 * The route performs the user-scoped lookup; this function decides what a
 * found (or missing) row means — pure, no database needed.
 *
 * Run on Node's built-in test runner.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { validateAccountSelection } from "../src/lib/social/scheduledPostRequest.ts";

test("a Facebook account found for the user is accepted", () => {
  const verdict = validateAccountSelection({ platform: "facebook" });

  assert.deepEqual(verdict, { ok: true, platform: "facebook" });
});

test("a row the user does not own (lookup miss) is rejected, indistinguishably", () => {
  const missing = validateAccountSelection(null);
  const absent = validateAccountSelection(undefined);

  assert.equal(missing.ok, false);
  assert.equal(
    missing.ok === false ? missing.message : "",
    "The selected social account was not found.",
  );
  // A foreign id and a nonexistent id must produce the SAME answer.
  assert.deepEqual(absent, missing);
});

test("an Instagram account is rejected until Instagram publishing exists", () => {
  const verdict = validateAccountSelection({ platform: "instagram" });

  assert.equal(verdict.ok, false);
  assert.equal(
    verdict.ok === false ? verdict.message : "",
    "Instagram publishing is not available yet. Choose a Facebook account.",
  );
});

test("any future non-Facebook platform is rejected with an honest message", () => {
  const verdict = validateAccountSelection({ platform: "youtube" });

  assert.equal(verdict.ok, false);
  assert.ok(
    verdict.ok === false &&
      verdict.message.includes("publishing is not available yet") &&
      verdict.message.includes("Choose a Facebook account"),
    verdict.ok === false ? verdict.message : "",
  );
});
