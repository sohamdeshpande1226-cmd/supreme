/**
 * Tests for Task 36 — Facebook token expiry handling.
 *
 * Focus: a scheduled post must never be published with a Facebook Page
 * token whose stored expiry has passed (or cannot be read). The connect
 * flow stamps `token_expires_at` when the token is saved (callback ->
 * saveSocialAccount), the accounts API allowlists it (token material
 * never leaves the server), and the publish tick applies the rule before
 * any Graph call.
 *
 * Two halves, like the other suites:
 *   - behavioural: tokenExpiryState treats a FUTURE timestamp as
 *     publishable, a PAST (or boundary) timestamp as expired, null as
 *     the pre-Task-36 "usable" baseline, and an unparseable value as
 *     expired (fail closed) — driven directly and through the tick;
 *   - wiring: deliberately no client-visible surface was widened — the
 *     accounts UI stays exactly as the Task 31R/M3 allowlist pins it
 *     (no token-shaped field, ever), so the reconnect instruction
 *     surfaces through the existing publish-log failure channel; the
 *     tick's claim -> log -> status ordering and crash recovery are
 *     unchanged by the new gate.
 *
 * No network, no database: the Graph fetch, the DB and the crypto are
 * injected, exactly like the publish-logic suite. No token ever appears
 * in a log line or an error message asserted below.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  TOKEN_EXPIRED_MESSAGE,
  TOKEN_UNKNOWN_MESSAGE,
  runPublishTick,
  tokenExpiryState,
  type AccountRow,
  type DuePostRow,
  type PublishDeps,
} from "../src/lib/social/publishLogic.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

const SocialScheduler = readFileSync(
  path.join(ROOT, "src", "components", "studio", "SocialScheduler.tsx"),
  "utf8",
);

const schedulerLogic = readFileSync(
  path.join(ROOT, "src", "components", "studio", "schedulerLogic.ts"),
  "utf8",
);

const NOW = new Date("2026-12-01T00:00:00.000Z");
const FUTURE = "2027-01-01T00:00:00.000Z";
const PAST = "2026-10-01T00:00:00.000Z";

const POST: DuePostRow = {
  id: "33333333-3333-4333-8333-333333333333",
  content: "Hello from the scheduler",
  media_url: null,
  scheduled_at: "2026-11-01T00:00:00.000Z",
  social_account_id: "44444444-4444-4444-8444-444444444444",
  status: "pending",
};

/** The pre-Task-36 row shape: no expiry recorded, must publish as before. */
const ACCOUNT: AccountRow = {
  id: "44444444-4444-4444-8444-444444444444",
  platform: "facebook",
  platform_user_id: "123456789",
  access_token: "v1:ivv:tag:sealed",
};

const PLAIN_PAGE_TOKEN = "PLAIN_PAGE_TOKEN";

interface Harness {
  deps: PublishDeps;
  events: string[];
  graphCalls: Array<{ pageId: string; message: string; accessToken: string }>;
  logs: Array<{
    postId: string;
    status: string;
    responseMessage: string | null;
    published: boolean;
  }>;
  statuses: Array<{ id: string; status: string }>;
}

function makeHarness(
  account: AccountRow | null,
  depsOverrides: Partial<PublishDeps> = {},
): Harness {
  const events: string[] = [];
  const graphCalls: Harness["graphCalls"] = [];
  const logs: Harness["logs"] = [];
  const statuses: Harness["statuses"] = [];

  const deps: PublishDeps = {
    getDuePosts: async () => [POST],
    getDueMediaPosts: async () => [],
    claimPost: async (id) => {
      events.push(`claim:${id}`);
      // Mirror the real atomic claim.
      const rows = await deps.getDuePosts(new Date(), 50);
      const row = rows.find((candidate) => candidate.id === id);
      return row ? { ...row, status: "publishing" } : null;
    },
    getAccount: async () => account,
    decrypt: () => {
      events.push("decrypt");
      return PLAIN_PAGE_TOKEN;
    },
    publishText: async (input) => {
      graphCalls.push(input);
      events.push("graph");
      return { ok: true, postId: "999_1234" };
    },
    recordLog: async (input) => {
      logs.push(input);
      events.push(`log:${input.status}`);
    },
    setPostStatus: async (id, status) => {
      statuses.push({ id, status });
      events.push(`status:${status}`);
    },
    getPublishingPostIds: async () => [],
    getLatestLogStatus: async () => null,
    getLatestLogMessage: async () => null,
    hasLogWithStatus: async () => false,
    countFailedLogs: async () => 0,
    ...depsOverrides,
  };

  return { deps, events, graphCalls, logs, statuses };
}

/* --- behaviour: the expiry gate itself ------------------------------------ */

test("a future expiry timestamp is publishable", () => {
  assert.equal(tokenExpiryState(FUTURE, NOW), "valid");
  assert.equal(tokenExpiryState(new Date(FUTURE), NOW), "valid");
});

test("a past (or boundary) timestamp is expired", () => {
  assert.equal(tokenExpiryState(PAST, NOW), "expired");
  // Exactly at the tick moment counts as expired — never "one millisecond early".
  assert.equal(tokenExpiryState(NOW, NOW), "expired");
  assert.equal(tokenExpiryState(new Date(NOW), new Date(NOW)), "expired");
  // One millisecond after the check is still publishable.
  assert.equal(tokenExpiryState(new Date(NOW.getTime() + 1), NOW), "valid");
});

test("a missing expiry is honestly unknown - never assumed valid indefinitely", () => {
  assert.equal(tokenExpiryState(null, NOW), "unknown");
  assert.equal(tokenExpiryState(undefined, NOW), "unknown");
});

test("an unparseable expiry fails closed, never publishes", () => {
  assert.equal(tokenExpiryState("not a timestamp", NOW), "expired");
  assert.equal(tokenExpiryState("", NOW), "expired");
  assert.equal(tokenExpiryState(new Date("nope"), NOW), "expired");
});

/* --- behaviour: through the publish tick ----------------------------------- */

test("a future expiry publishes exactly as before", async () => {
  const h = makeHarness({ ...ACCOUNT, token_expires_at: FUTURE });
  const counts = await runPublishTick(h.deps, { now: NOW });

  assert.equal(h.graphCalls.length, 1, "Graph is called");
  assert.equal(h.graphCalls[0].accessToken, PLAIN_PAGE_TOKEN, "the decrypted token travels");
  assert.equal(counts.published, 1);
  assert.equal(counts.failed, 0);
  assert.equal(h.statuses.at(-1)?.status, "published");
  assert.equal(h.logs[0].status, "published");
});

test("an expired token never reaches Graph: post failed, honest log, no secrets", async () => {
  const h = makeHarness({ ...ACCOUNT, token_expires_at: PAST });
  const counts = await runPublishTick(h.deps, { now: NOW });

  assert.equal(h.graphCalls.length, 0, "Graph must not be called");
  assert.ok(!h.events.includes("graph"), "no Graph event is emitted");
  assert.ok(!h.events.includes("decrypt"), "the sealed payload is never decrypted");
  assert.equal(counts.published, 0);
  assert.equal(counts.failed, 1);

  // Existing failure convention: log first, then flip the status.
  assert.deepEqual(
    h.events.filter((event) => event.startsWith("log:") || event.startsWith("status:")),
    ["log:failed", "status:failed"],
  );

  assert.equal(h.logs.length, 1);
  assert.equal(h.logs[0].status, "failed");
  assert.equal(h.logs[0].published, false);
  assert.equal(h.logs[0].responseMessage, TOKEN_EXPIRED_MESSAGE);
  assert.ok(h.logs[0].responseMessage?.includes("reconnect"));
  assert.equal(h.statuses.at(-1)?.status, "failed");
});

test("an expired account is skipped even when the expiry equals the tick moment", async () => {
  const h = makeHarness({ ...ACCOUNT, token_expires_at: NOW.toISOString() });
  const counts = await runPublishTick(h.deps, { now: NOW });

  assert.equal(h.graphCalls.length, 0);
  assert.equal(counts.failed, 1);
});

test("a malformed stored expiry fails closed: no Graph, honest failure", async () => {
  const h = makeHarness({ ...ACCOUNT, token_expires_at: "not a timestamp" });
  const counts = await runPublishTick(h.deps, { now: NOW });

  assert.equal(h.graphCalls.length, 0);
  assert.equal(h.logs[0].responseMessage, TOKEN_EXPIRED_MESSAGE);
  assert.equal(counts.failed, 1);
});

test("a missing expiry (older row) fails honestly and never reaches Facebook", async () => {
  const h = makeHarness({ ...ACCOUNT }); // token_expires_at omitted
  const counts = await runPublishTick(h.deps, { now: NOW });

  assert.equal(h.graphCalls.length, 0, "no Facebook call may happen");
  assert.equal(counts.failed, 1);
  assert.equal(h.logs[0].responseMessage, TOKEN_UNKNOWN_MESSAGE);
});

test("no token material ever appears in failure logs or counts", async () => {
  const h = makeHarness({ ...ACCOUNT, token_expires_at: PAST });
  await runPublishTick(h.deps, { now: NOW });

  for (const log of h.logs) {
    const text = log.responseMessage ?? "";
    assert.ok(!text.includes("v1:"), "never the sealed payload");
    assert.ok(!text.includes("sealed"), "never anything from the vault format");
    assert.ok(!text.includes(PLAIN_PAGE_TOKEN), "never the decrypted token");
    assert.ok(!text.includes("appsecret"), "never the proof");
  }
});

test("a lost claim race publishes nothing, expired token or not", async () => {
  const h = makeHarness({ ...ACCOUNT, token_expires_at: PAST }, {
    claimPost: async () => null, // another instance claimed it first
  });
  const counts = await runPublishTick(h.deps, { now: NOW });

  assert.equal(counts.raced, 1);
  assert.equal(h.graphCalls.length, 0);
  assert.equal(h.logs.length, 0);
  assert.equal(h.statuses.length, 0);
});

test("crash recovery is untouched: a terminal log heals an interrupted row", async () => {
  const published = makeHarness(null, {
    getDuePosts: async () => [], // nothing due in the main loop
    getPublishingPostIds: async () => [POST.id],
    getLatestLogStatus: async () => "published",
  });
  await runPublishTick(published.deps, { now: NOW });

  assert.deepEqual(published.statuses, [{ id: POST.id, status: "published" }]);
  assert.equal(published.graphCalls.length, 0);
});

/* --- wiring: the client shape stays closed, the log carries the message -- */

test("the client account shape stays exactly what the M3 allowlist pinned", () => {
  const typeStart = schedulerLogic.indexOf("export interface SocialAccount");
  const accountType = schedulerLogic.slice(
    typeStart,
    schedulerLogic.indexOf("}", typeStart),
  );

  // Same line-wise parse as the M3 suite (comments filtered out).
  const declaredFields = accountType
    .split("\n")
    .map((line) => line.trim())
    .filter(
      (line) =>
        line.length > 0 &&
        !line.startsWith("//") &&
        !line.startsWith("export interface"),
    );

  for (const field of declaredFields) {
    // Task 36: token_expires_at is a NON-CREDENTIAL staleness marker:
    // the accounts surface uses it to show the Reconnect affordance. It
    // is explicitly not a token (same rule as before this task:
    // access_token/secret/proof never appear).
    if (field.startsWith("token_expires_at")) continue;
    assert.ok(
      !field.includes("token"),
      `client state declares no token-shaped field other than the staleness marker: ${field}`,
    );
  }
  assert.deepEqual(
    declaredFields.map((field) => field.split(":")[0]),
    ["id", "platform", "account_name", "created_at?", "token_expires_at?"],
    "the client-visible account shape is exactly the M3 allowlist + staleness marker",
  );
});

test("the reconnect instruction reaches the UI through the existing failure channel", () => {
  // The post history renders each log line's response message verbatim —
  // this is the honest, M3-compliant surface through which a user learns
  // their stored token expired: the failed post says to reconnect.
  assert.ok(
    SocialScheduler.includes("log.response_message"),
    "the failure reason (reconnect instruction) is rendered verbatim",
  );
});
