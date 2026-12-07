/**
 * Unit tests for the publish-logs endpoint's request resolver.
 *
 * Runs on Node's built-in test runner (no framework, no network, no
 * database) against src/lib/social/publishLogsRequest.ts — the module
 * GET /api/publish-logs calls before touching the database.
 *
 * Focus: the behaviours the endpoint is judged on —
 *   1. a VALID postId returns that post's logs for the current user;
 *   2. MISSING / INVALID ids are clear 400s before any database work;
 *   3. OWNERSHIP — posts that are not the current user's (including the
 *      legacy hardcoded zero id) answer 404 and never read log rows;
 *   4. FAILURES stay generic: no error details in the response.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  resolvePublishLogsRequest,
  type PublishLogsDeps,
} from "../src/lib/social/publishLogsRequest.ts";

const POST_ID = "11111111-1111-4111-8111-111111111111";
const ZERO_ID = "00000000-0000-0000-0000-000000000000";
const DEV_USER = "test-user";

const OWNED_LOGS = [
  {
    id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    status: "published",
    response_message: "Published as 12345",
  },
];

interface Calls {
  owned: Array<{ postId: string; userId: string }>;
  logs: string[];
}

function makeDeps(overrides: Partial<PublishLogsDeps> = {}): {
  deps: PublishLogsDeps;
  calls: Calls;
} {
  const calls: Calls = { owned: [], logs: [] };

  const deps: PublishLogsDeps = {
    getOwnedPost: async (postId, userId) => {
      calls.owned.push({ postId, userId });
      return { id: postId };
    },
    getLogs: async (postId) => {
      calls.logs.push(postId);
      return OWNED_LOGS;
    },
    ...overrides,
  };

  return { deps, calls };
}

test("valid postId: returns that post's logs for the current user", async () => {
  const { deps, calls } = makeDeps();

  const result = await resolvePublishLogsRequest(POST_ID, DEV_USER, deps);

  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { success: true, logs: OWNED_LOGS });
  // Ownership was checked against the development user, then logs were
  // read with the exact id the caller supplied.
  assert.deepEqual(calls.owned, [{ postId: POST_ID, userId: DEV_USER }]);
  assert.deepEqual(calls.logs, [POST_ID]);
});

test("valid postId with no outcomes: 200 with an empty log list", async () => {
  const { deps } = makeDeps({ getLogs: async () => [] });

  const result = await resolvePublishLogsRequest(POST_ID, DEV_USER, deps);

  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { success: true, logs: [] });
});

test("success body keeps the original response shape", async () => {
  const { deps } = makeDeps();

  const { body } = await resolvePublishLogsRequest(POST_ID, DEV_USER, deps);

  assert.deepEqual(Object.keys(body).sort(), ["logs", "success"]);
  assert.equal(body.success, true);
});

test("missing postId: 400 before any database work", async () => {
  const { deps, calls } = makeDeps();

  const result = await resolvePublishLogsRequest(null, DEV_USER, deps);

  assert.equal(result.status, 400);
  assert.deepEqual(result.body, {
    success: false,
    message: "postId is required",
  });
  assert.equal(calls.owned.length, 0);
  assert.equal(calls.logs.length, 0);
});

test("empty postId: 400 before any database work", async () => {
  const { deps, calls } = makeDeps();

  const result = await resolvePublishLogsRequest("", DEV_USER, deps);

  assert.equal(result.status, 400);
  assert.deepEqual(result.body, {
    success: false,
    message: "postId is required",
  });
  assert.equal(calls.owned.length, 0);
  assert.equal(calls.logs.length, 0);
});

test("invalid UUID: 400 with a clear message, no database work", async () => {
  const { deps, calls } = makeDeps();

  for (const bad of [
    "not-a-uuid",
    "11111111-1111-4111-8111", // truncated
    "11111111-1111-4111-8111-1111111111111", // one char too many
    "zzzzzzzz-1111-4111-8111-111111111111", // non-hex
    "11111111111141118111111111111111", // no dashes
  ]) {
    const result = await resolvePublishLogsRequest(bad, DEV_USER, deps);
    assert.equal(result.status, 400, `expected 400 for ${bad}`);
    assert.deepEqual(result.body, {
      success: false,
      message: "Invalid post ID",
    });
  }

  assert.equal(calls.owned.length, 0);
  assert.equal(calls.logs.length, 0);
});

test("uppercase UUID: accepted (format check is case-insensitive)", async () => {
  const { deps } = makeDeps();

  const result = await resolvePublishLogsRequest(
    POST_ID.toUpperCase(),
    DEV_USER,
    deps,
  );

  assert.equal(result.status, 200);
});

test("post not owned by the current user: 404 and logs never read", async () => {
  const { deps, calls } = makeDeps({ getOwnedPost: async () => null });

  const result = await resolvePublishLogsRequest(POST_ID, DEV_USER, deps);

  assert.equal(result.status, 404);
  assert.deepEqual(result.body, { success: false, message: "Post not found" });
  // Ownership gates the log read — a stranger learns nothing.
  assert.equal(calls.logs.length, 0);
});

test("legacy zero id: format-valid but not owned -> 404, no fake success", async () => {
  // Before the fix this id was hardcoded and always returned an empty
  // success. It now passes format validation but must fail ownership.
  const reached: string[] = [];
  const { deps, calls } = makeDeps({
    getOwnedPost: async (postId) => {
      reached.push(postId);
      return null;
    },
  });

  const result = await resolvePublishLogsRequest(ZERO_ID, DEV_USER, deps);

  assert.equal(result.status, 404);
  assert.deepEqual(result.body, { success: false, message: "Post not found" });
  assert.deepEqual(reached, [ZERO_ID]); // the id DID reach the owner check
  assert.equal(calls.logs.length, 0);
});

test("ownership query failure: 500 with the generic message only", async () => {
  const { deps } = makeDeps({
    getOwnedPost: async () => {
      throw new Error("connect ECONNREFUSED postgres://user:secret@db.example");
    },
  });

  const result = await resolvePublishLogsRequest(POST_ID, DEV_USER, deps);

  assert.equal(result.status, 500);
  assert.deepEqual(result.body, {
    success: false,
    message: "Failed to fetch publish logs",
  });
  // The raw error (connection details) must never reach the client.
  const serialised = JSON.stringify(result.body);
  assert.ok(!serialised.includes("postgres://"));
  assert.ok(!serialised.includes("secret"));
});

test("log query failure: 500 with the same generic message", async () => {
  const { deps } = makeDeps({
    getLogs: async () => {
      throw new Error('relation "publish_logs" does not exist');
    },
  });

  const result = await resolvePublishLogsRequest(POST_ID, DEV_USER, deps);

  assert.equal(result.status, 500);
  assert.deepEqual(result.body, {
    success: false,
    message: "Failed to fetch publish logs",
  });
});
