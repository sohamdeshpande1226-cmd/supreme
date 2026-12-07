/**
 * Unit tests for the scheduler's cron publishing tick.
 *
 * Runs on Node's built-in test runner (no framework, no network, no
 * database) against src/lib/social/publishLogic.ts — the module the
 * /api/cron/publish endpoint calls after its secret check.
 *
 * Focus: the four behaviours the endpoint is judged on —
 *   1. UNAUTHORIZED cron requests are refused (including the fail-closed
 *      "no secret configured" state);
 *   2. SUCCESS publishes exactly once with the decrypted token, logging the
 *      outcome BEFORE the status flips (the crash-recovery ordering);
 *   3. FAILURE paths (Graph rejection, decrypt error, missing account)
 *      record why and never call Facebook when they cannot;
 *   4. DUPLICATE PREVENTION — lost claim races never reach Facebook,
 *      healing only follows an existing outcome log, interrupted rows
 *      without a log stay untouched, and media posts are logged once.
 */

import { createHmac } from "node:crypto";
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  MEDIA_SKIP_MESSAGE,
  authoriseCron,
  buildFeedRequest,
  runPublishTick,
  summariseGraphError,
  type AccountRow,
  type DuePostRow,
  type PublishDeps,
} from "../src/lib/social/publishLogic.ts";

const SECRET = "0123456789abcdef0123456789abcdef";

const DUE_POST: DuePostRow = {
  id: "11111111-1111-4111-8111-111111111111",
  content: "Hello from the scheduler",
  media_url: null,
  scheduled_at: "2026-11-02T00:00:00.000Z",
  social_account_id: "22222222-2222-4222-8222-222222222222",
  status: "pending",
};

const ACCOUNT: AccountRow = {
  id: "22222222-2222-4222-8222-222222222222",
  platform: "facebook",
  platform_user_id: "999888777666555",
  access_token: "v1:ivv:tag:sealed",
  token_expires_at: new Date(Date.now() + 86_400_000).toISOString(),
};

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
  markSkippedLogged(): void;
}

function makeHarness(overrides: Partial<PublishDeps> = {}): Harness {
  const events: string[] = [];
  const graphCalls: Harness["graphCalls"] = [];
  const logs: Harness["logs"] = [];
  const statuses: Harness["statuses"] = [];
  const skipped = new Set<string>();

  const deps: PublishDeps = {
    getDuePosts: async () => [DUE_POST],
    // Task 16 (AUD-003): media rows arrive through their own bounded
    // query, never through the text window — the default tick has no
    // media backlog.
    getDueMediaPosts: async () => [],
    claimPost: async (id) => {
      events.push(`claim:${id}`);
      // Mirror the real atomic claim: it returns THE row that was due
      // (whatever the current getDuePosts override says), or null.
      const rows = await deps.getDuePosts(new Date(), 50);
      const row = rows.find((candidate) => candidate.id === id);
      return row ? { ...row, status: "publishing" } : null;
    },
    getAccount: async () => ACCOUNT,
    decrypt: (encrypted) => {
      events.push("decrypt");
      assert.equal(encrypted, ACCOUNT.access_token, "decrypt receives the sealed payload");
      return "PLAIN_PAGE_TOKEN";
    },
    publishText: async (input) => {
      graphCalls.push(input);
      events.push("graph");
      return { ok: true, postId: "999_1234" };
    },
    recordLog: async (input) => {
      logs.push(input);
      events.push(`log:${input.status}`);
      if (input.status === "skipped") skipped.add(input.postId);
    },
    setPostStatus: async (id, status) => {
      statuses.push({ id, status });
      events.push(`status:${status}`);
    },
    getPublishingPostIds: async () => [],
    getLatestLogStatus: async () => null,
    getLatestLogMessage: async () => null,
    hasLogWithStatus: async (postId, status) =>
      status === "skipped" && skipped.has(postId),
    countFailedLogs: async () => 0,
    ...overrides,
  };

  return {
    deps,
    events,
    graphCalls,
    logs,
    statuses,
    markSkippedLogged: () => skipped.add(DUE_POST.id),
  };
}

/* ------------------------------------------------------------------ *
 * 1. UNAUTHORIZED cron requests
 * ------------------------------------------------------------------ */

test("cron auth: refuses everyone when no CRON_SECRET is configured (fail closed)", () => {
  const result = authoriseCron(`Bearer ${SECRET}`, undefined);

  assert.equal(result.ok, false);
  assert.equal(result.status, 503);
  assert.ok(!result.message.includes(SECRET));
});

test("cron auth: refuses a request with no Authorization header", () => {
  const result = authoriseCron(null, SECRET);

  assert.equal(result.ok, false);
  assert.equal(result.status, 401);
});

test("cron auth: refuses a wrong secret", () => {
  const result = authoriseCron("Bearer wrong-secret", SECRET);

  assert.equal(result.ok, false);
  assert.equal(result.status, 401);
  assert.equal(result.message, "Unauthorized.");
});

test("cron auth: refuses a correct secret without the Bearer scheme", () => {
  const result = authoriseCron(SECRET, SECRET);

  assert.equal(result.ok, false);
  assert.equal(result.status, 401);
});

test("cron auth: accepts the exact Bearer secret", () => {
  const result = authoriseCron(`Bearer ${SECRET}`, SECRET);

  assert.equal(result.ok, true);
  assert.equal(result.status, 200);
});

/* ------------------------------------------------------------------ *
 * 2. SUCCESS
 * ------------------------------------------------------------------ */

test("success: claims, decrypts server-side, publishes and logs before the status flip", async () => {
  const h = makeHarness();

  const counts = await runPublishTick(h.deps);

  assert.equal(counts.claimed, 1);
  assert.equal(counts.published, 1);
  assert.equal(counts.failed, 0);

  // The Graph call received the PLAINTEXT token, the right Page and content.
  assert.equal(h.graphCalls.length, 1);
  assert.equal(h.graphCalls[0]!.pageId, "999888777666555");
  assert.equal(h.graphCalls[0]!.message, DUE_POST.content);
  assert.equal(h.graphCalls[0]!.accessToken, "PLAIN_PAGE_TOKEN");

  // Sealed payload must never reach Facebook; plaintext never gets logged.
  assert.equal(h.logs.length, 1);
  assert.equal(h.logs[0]!.status, "published");
  assert.equal(h.logs[0]!.published, true);
  assert.match(h.logs[0]!.responseMessage ?? "", /999_1234/);
  assert.ok(!JSON.stringify(h.logs).includes("PLAIN_PAGE_TOKEN"));

  // Crash-recovery ordering: the outcome log lands BEFORE the status flips.
  assert.deepEqual(h.events, [
    `claim:${DUE_POST.id}`,
    "decrypt",
    "graph",
    "log:published",
    "status:published",
  ]);
  assert.equal(h.statuses[0]!.status, "published");
});

/* ------------------------------------------------------------------ *
 * 3. FAILURE
 * ------------------------------------------------------------------ */

test("failure: a Graph rejection marks the post failed with the reason logged", async () => {
  const h = makeHarness({
    publishText: async () => ({
      ok: false,
      error: "Facebook rejected the request (code 200): permissions denied",
    }),
  });

  const counts = await runPublishTick(h.deps);

  assert.equal(counts.failed, 1);
  assert.equal(counts.published, 0);
  assert.equal(h.logs[0]!.status, "failed");
  assert.match(h.logs[0]!.responseMessage ?? "", /code 200/);
  assert.equal(h.statuses[0]!.status, "failed");
  // Failure also logs before status — same recovery ordering.
  assert.deepEqual(h.events.slice(-2), ["log:failed", "status:failed"]);
});

test("failure: a decrypt error fails the post without calling Facebook", async () => {
  const h = makeHarness({
    decrypt: () => {
      throw new Error("Token decryption failed (wrong key or tampered data).");
    },
  });

  const counts = await runPublishTick(h.deps);

  assert.equal(counts.failed, 1);
  assert.equal(h.graphCalls.length, 0);
  assert.match(h.logs[0]!.responseMessage ?? "", /decryption failed/);
  assert.equal(h.statuses[0]!.status, "failed");
});

test("failure: a missing account row fails the post without calling Facebook", async () => {
  const h = makeHarness({ getAccount: async () => null });

  const counts = await runPublishTick(h.deps);

  assert.equal(counts.failed, 1);
  assert.equal(h.graphCalls.length, 0);
  assert.match(h.logs[0]!.responseMessage ?? "", /no longer exists/);
});

test("failure: a post with no linked account fails without calling Facebook", async () => {
  const h = makeHarness({
    getDuePosts: async () => [{ ...DUE_POST, social_account_id: null }],
  });

  const counts = await runPublishTick(h.deps);

  assert.equal(counts.failed, 1);
  assert.equal(h.graphCalls.length, 0);
  assert.match(h.logs[0]!.responseMessage ?? "", /not linked/);
});

test("connection-only: a linked Instagram account is never published to", async () => {
  // Instagram rows exist for connection only. Even if one somehow ends up
  // linked to a due post, the tick must refuse it before any decryption or
  // Graph call — no Instagram publishing exists in this phase.
  const h = makeHarness({
    getAccount: async () => ({ ...ACCOUNT, platform: "instagram" }),
  });

  const counts = await runPublishTick(h.deps);

  assert.equal(counts.published, 0);
  assert.equal(counts.failed, 1);
  assert.equal(h.graphCalls.length, 0, "no Graph call for a non-Facebook platform");
  assert.equal(h.logs[0]!.status, "failed");
  assert.match(h.logs[0]!.responseMessage ?? "", /not a Facebook Page/);
  // The platform gate runs before decryption — the sealed token never opens.
  assert.ok(!h.events.includes("decrypt"));
});

/* ------------------------------------------------------------------ *
 * 4. DUPLICATE PREVENTION
 * ------------------------------------------------------------------ */

test("duplicate prevention: losing the claim race never reaches Facebook", async () => {
  const h = makeHarness({
    claimPost: async () => null, // another instance won
  });

  const counts = await runPublishTick(h.deps);

  assert.equal(counts.raced, 1);
  assert.equal(counts.claimed, 0);
  assert.equal(counts.published, 0);
  assert.equal(counts.failed, 0);
  // No Facebook call, no log, no status change for a post we do not own.
  assert.equal(h.graphCalls.length, 0);
  assert.equal(h.logs.length, 0);
  assert.equal(h.statuses.length, 0);
});

test("duplicate prevention: healing follows an existing outcome log and never re-publishes", async () => {
  const healedId = "33333333-3333-4333-8333-333333333333";
  const h = makeHarness({
    getDuePosts: async () => [], // this tick has nothing due
    getPublishingPostIds: async () => [healedId],
    getLatestLogStatus: async () => "published",
  });

  const counts = await runPublishTick(h.deps);

  assert.equal(counts.healed, 1);
  assert.deepEqual(h.statuses, [{ id: healedId, status: "published" }]);
  assert.equal(h.graphCalls.length, 0, "healing must not publish again");
});

test("duplicate prevention: a 'publishing' row with no log is left untouched", async () => {
  const stuckId = "44444444-4444-4444-8444-444444444444";
  const h = makeHarness({
    getDuePosts: async () => [],
    getPublishingPostIds: async () => [stuckId],
    getLatestLogStatus: async () => null, // may be another instance mid-flight
  });

  const counts = await runPublishTick(h.deps);

  assert.equal(counts.healed, 0);
  assert.equal(h.statuses.length, 0, "no blind status flip");
  assert.equal(h.graphCalls.length, 0);
});

test("duplicate prevention: media posts stay pending, are logged once, never claimed", async () => {
  const mediaPost: DuePostRow = {
    ...DUE_POST,
    id: "55555555-5555-4555-8555-555555555555",
    media_url: "https://cdn.example.com/photo.jpg",
  };
  // Task 16 (AUD-003): media rows arrive through their OWN bounded query,
  // never through the text window — this pin moved forward from the old
  // getDuePosts injection, all behavioural assertions below are unchanged.
  const h = makeHarness({
    getDueMediaPosts: async () => [mediaPost],
    getDuePosts: async () => [],
  });

  const first = await runPublishTick(h.deps);
  assert.equal(first.skipped, 1);
  assert.equal(first.claimed, 0, "media posts are never claimed");
  assert.equal(h.logs.length, 1);
  assert.equal(h.logs[0]!.status, "skipped");
  assert.equal(h.logs[0]!.responseMessage, MEDIA_SKIP_MESSAGE);
  assert.equal(h.statuses.length, 0, "status stays pending");
  assert.equal(h.graphCalls.length, 0);

  // Second tick: the skip is already logged, so nothing is written again.
  const second = await runPublishTick(h.deps);
  assert.equal(second.skipped, 1);
  assert.equal(h.logs.length, 1, "exactly one skip log across ticks");
});

test("AUD-003: a media backlog can never starve the text window — text still publishes", async () => {
  const mediaPost: DuePostRow = {
    ...DUE_POST,
    id: "55555555-5555-4555-8555-555555555555",
    media_url: "https://cdn.example.com/photo.jpg",
  };
  const h = makeHarness({
    // The media query and the text query are separate: the text window
    // only ever sees text rows, however big the media backlog is.
    getDueMediaPosts: async () => [mediaPost],
    getDuePosts: async () => [DUE_POST],
  });

  const counts = await runPublishTick(h.deps);

  assert.equal(counts.skipped, 1, "the media row got its honest skip log");
  assert.equal(counts.claimed, 1, "the text post still consumed its own slot");
  assert.equal(counts.published, 1, "the media backlog did not crowd text out");
  assert.equal(h.graphCalls.length, 1, "exactly one Graph call, for the text post");

  // Skip-logging happens in the dedicated media phase, BEFORE any claim.
  assert.equal(h.events[0], "log:skipped", "media phase runs first");
  assert.ok(h.events.includes(`claim:${DUE_POST.id}`), "text claim still happens");
  assert.deepEqual(
    h.logs.map((log) => log.status).sort(),
    ["published", "skipped"],
    "one log per row, each from its own phase",
  );
});

test("AUD-005: the claim receives the tick's now, and an unclaimable post never publishes", async () => {
  const fixedNow = new Date("2026-11-05T12:00:00.000Z");
  const seen: Array<{ id: string; now: Date }> = [];
  const h = makeHarness({
    // Mirrors the real atomic SQL after AUD-005: scheduled_at > now makes
    // the claim match nothing, exactly like a lost race.
    claimPost: async (id, now) => {
      seen.push({ id, now });
      return null;
    },
  });

  const counts = await runPublishTick(h.deps, { now: fixedNow });

  assert.equal(seen.length, 1, "the due post reached the claim");
  assert.equal(seen[0]!.id, DUE_POST.id);
  assert.equal(
    seen[0]!.now,
    fixedNow,
    "claimPost gets the tick's clock so the WHERE clause can recheck scheduled_at",
  );
  assert.equal(counts.raced, 1, "counted as unclaimable, not as a failure");
  assert.equal(counts.published, 0, "a rescheduled-future post never publishes");
  assert.equal(counts.claimed, 0);
  assert.equal(h.graphCalls.length, 0, "no Facebook call");
  assert.equal(h.logs.length, 0, "no outcome log for a post we do not own");
  assert.equal(h.statuses.length, 0, "status untouched");
});

/* ------------------------------------------------------------------ *
 * Request construction and error summarising
 * ------------------------------------------------------------------ */

test("buildFeedRequest: the token travels in the body, never in the URL", () => {
  const { url, body } = buildFeedRequest({
    pageId: "999888777666555",
    message: "Scheduled hello",
    accessToken: "PLAIN_PAGE_TOKEN",
    appSecret: "app-secret-value",
  });

  assert.ok(url.startsWith("https://graph.facebook.com/v25.0/999888777666555/feed"));
  assert.ok(!url.includes("PLAIN_PAGE_TOKEN"), "no token in the URL");
  assert.ok(!url.includes("app-secret-value"), "no secret in the URL");

  assert.equal(body.get("access_token"), "PLAIN_PAGE_TOKEN");
  assert.equal(body.get("message"), "Scheduled hello");

  const expectedProof = createHmac("sha256", "app-secret-value")
    .update("PLAIN_PAGE_TOKEN")
    .digest("hex");
  assert.equal(body.get("appsecret_proof"), expectedProof);
});

test("summariseGraphError: keeps code and message, truncates, falls back safely", () => {
  const long = "x".repeat(500);
  const summary = summariseGraphError(
    { code: 200, message: long },
    "fallback",
    300,
  );

  assert.ok(summary.includes("(code 200)"));
  assert.ok(summary.length <= 300, "truncated to the cap");

  assert.equal(summariseGraphError(undefined, "fallback"), "fallback");
  assert.equal(summariseGraphError("just a string", "fallback"), "fallback");
  assert.equal(summariseGraphError({}, "fallback"), "fallback");
});
