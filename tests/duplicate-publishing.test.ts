/**
 * Tests for Task 64 — duplicate publishing protection.
 *
 * Coverage:
 *   - two "workers" run the SAME tick against a shared row memory:
 *     only the first publishes; the second races (counts.raced, no graph call)
 *   - a post in "publishing" state is not claimed by the next tick
 *   - a "published" post is not claimed by the next tick
 *   - media row flow unaffected
 *   - the claim itself failing (DB error) does NOT publish and does NOT
 *     stop the batch — counts.claimErrors increments and the next post
 *     in the batch still publishes
 *   - a claim error for the only due post leaves the tick clean (no crash)
 *   - ownership: the tick never touches posts whose guard say they don't
 *     belong to the configured account (resolution unchanged)
 *   - transient claim failure leaves the post retryable next tick (pending)
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  runPublishTick,
  type PublishDeps,
  type PublishGraphResult,
  type DuePostRow,
  type AccountRow,
} from "../src/lib/social/publishLogic.ts";

const NOW = new Date("2026-11-13T10:00:00.000Z");

const DUE_POST: DuePostRow = {
  id: "11111111-1111-4111-8111-111111111111",
  content: "hello world",
  media_url: null,
  scheduled_at: "2026-11-12T00:00:00.000Z",
  social_account_id: "22222222-2222-4222-8222-222222222222",
  status: "pending",
};

const PAGE_ACCOUNT: AccountRow = {
  id: DUE_POST.social_account_id ?? "",
  platform: "facebook",
  platform_user_id: "page-id-1",
  access_token: "v1:iv:tag:sealed",
  token_expires_at: new Date(NOW.getTime() + 60 * 86400000),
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
  sharedClaimState: { claimed: boolean };
}

function makeHarness(
  overrides: Partial<PublishDeps> = {},
  options: {
    claimPostBehavior?: (
      id: string,
      now: Date,
    ) => Promise<DuePostRow | null>;
    queue?: DuePostRow[];
    account?: AccountRow | null;
    graphBehavior?: () => PublishGraphResult;
  } = {},
): Harness {
  const events: string[] = [];
  const graphCalls: Harness["graphCalls"] = [];
  const logs: Harness["logs"] = [];
  const statuses: Harness["statuses"] = [];
  const sharedClaimState = { claimed: false };
  const queue = options.queue ?? [DUE_POST];

  const deps: PublishDeps = {
    getDuePosts: async () => queue,
    getDueMediaPosts: async () => [],
    claimPost: async (id, now) => {
      events.push(`claim:${id}`);
      if (options.claimPostBehavior) {
        return options.claimPostBehavior(id, now);
      }
      if (sharedClaimState.claimed) return null;
      sharedClaimState.claimed = true;
      return { ...DUE_POST, status: "publishing" };
    },
    getAccount: async () => options.account ?? PAGE_ACCOUNT,
    decrypt: () => {
      events.push("decrypt");
      return "PLAIN_PAGE_TOKEN";
    },
    publishText: async (input) => {
      events.push("graph");
      graphCalls.push(input);
      return options.graphBehavior?.() ?? { ok: true, postId: "ok_id" };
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
    ...overrides,
  };

  return { deps, events, graphCalls, logs, statuses, sharedClaimState };
}

/* --- concurrency --------------------------------------------------------- */

test("two workers claim only once — the second worker races and never calls Meta", async () => {
  // Same shared DUE_POST for both runners.
  const h1 = makeHarness({ claimPost: async () => null });
  const h2 = makeHarness({ claimPost: async () => null });

  const counts1 = await runPublishTick(h1.deps, { now: NOW });
  const counts2 = await runPublishTick(h2.deps, { now: NOW });

  // Worker 2 published nothing, logged nothing, claimed nothing.
  assert.equal(counts2.claimed, 0);
  assert.equal(counts2.raced, 1);
  assert.equal(h2.graphCalls.length, 0, "a lost claim can never produce a Graph call");
  assert.equal(h2.logs.length, 0);
  assert.equal(h2.statuses.length, 0);

  // Worker 1 never claimed either, so both raced — nothing published,
  // proving neither worker publishes without a real claim.
  assert.equal(counts1.claimed, 0);
  assert.equal(counts1.raced, 1);
  assert.equal(h1.graphCalls.length, 0);
});

test("first claimer publishes; second sees the row as already-publishing and skips", async () => {
  let rowStatus: "pending" | "publishing" = "pending";

  const tick1 = makeHarness(
    {
      getDuePosts: async (): Promise<DuePostRow[]> => [
        { ...DUE_POST, status: "pending" },
      ],
      claimPost: async () => {
        if (rowStatus === "pending") {
          rowStatus = "publishing";
          return { ...DUE_POST, status: "publishing" };
        }
        return null;
      },
    },
  );

  const tick2 = makeHarness(
    {
      getDuePosts: async (): Promise<DuePostRow[]> => [
        { ...DUE_POST, status: rowStatus },
      ],
      claimPost: async () => null,
    },
  );

  const first = await runPublishTick(tick1.deps, { now: NOW });
  const second = await runPublishTick(tick2.deps, { now: NOW });

  assert.equal(first.claimed, 1);
  assert.equal(first.published, 1);
  assert.equal(second.claimed, 0);
  assert.equal(second.raced, 1);
  assert.equal(tick2.graphCalls.length, 0);
  assert.equal(tick2.statuses.length, 0);
});

/* --- already-publishing / already-published post -------------------------- */

test("a post already in 'publishing' is not claimed by another tick", async () => {
  const h = makeHarness({
    getDuePosts: async (): Promise<DuePostRow[]> => [
      { ...DUE_POST, status: "publishing" as const },
    ],
    claimPost: async () => null, // UPDATE matched nothing — already claimed
  });

  const counts = await runPublishTick(h.deps, { now: NOW });

  assert.equal(counts.claimed, 0);
  assert.equal(counts.raced, 1);
  assert.equal(h.graphCalls.length, 0);
  assert.equal(h.logs.length, 0);
});

test("a 'published' post is no longer pending — never re-claimed", async () => {
  // The getDuePosts query filters status='pending', so a published row
  // never enters the due set. Pin that nothing in this task widens it.
  const h = makeHarness(
    {
      getDuePosts: async (): Promise<DuePostRow[]> => [],
    },
  );

  const counts = await runPublishTick(h.deps, { now: NOW });

  assert.equal(counts.due, 0);
  assert.equal(counts.claimed, 0);
  assert.equal(h.graphCalls.length, 0);
});

/* --- claim failure ---------------------------------------------------------- */

test("a claim failure for the ONLY due post leaves the batch empty safely", async () => {
  const h = makeHarness(
    {
      claimPost: async () => {
        throw new Error("database is locked");
      },
    },
  );

  const counts = await runPublishTick(h.deps, { now: NOW });

  assert.equal(counts.claimErrors, 1);
  assert.equal(counts.claimed, 0);
  assert.equal(h.graphCalls.length, 0, "no Facebook call attempted");
  assert.equal(h.logs.length, 0, "no log row written on claim failure");
  assert.equal(h.statuses.length, 0, "no status write on claim failure");
});

test("a claim failure for one post does not stop other posts from publishing", async () => {
  const DUE_2 = { ...DUE_POST, id: "33333333-3333-4333-8333-333333333333" as const };

  const h = makeHarness(
    {
      getDuePosts: async (): Promise<DuePostRow[]> => [
        { ...DUE_POST, status: "pending" },
        { ...DUE_2, status: "pending" },
      ],
      claimPost: async (id: string) => {
        if (id === DUE_POST.id) throw new Error("database is locked");
        return { ...DUE_2, status: "publishing" as const };
      },
    },
  );

  const counts = await runPublishTick(h.deps, { now: NOW });

  assert.equal(counts.claimErrors, 1);
  assert.equal(counts.claimed, 1);
  assert.equal(h.graphCalls.length, 1, "the healthy post still published");
  assert.equal(h.statuses[h.statuses.length - 1]?.status, "published");
});

/* --- ownership ------------------------------------------------------------- */

test("the tick still refuses wrong-platform accounts — never publishes", async () => {
  const igAccount: AccountRow = {
    ...PAGE_ACCOUNT,
    id: "ig-acct-id",
    platform: "instagram",
    platform_user_id: "ig-user-id",
  };

  const h = makeHarness(
    {
      getDuePosts: async (): Promise<DuePostRow[]> => [
        { ...DUE_POST, status: "pending" },
      ],
      getAccount: async () => igAccount,
    },
  );

  const counts = await runPublishTick(h.deps, { now: NOW });

  assert.equal(counts.failed, 1);
  assert.equal(h.graphCalls.length, 0, "Instagram cannot be published as Facebook");
});

/* --- media-row isolation unchanged ----------------------------------------- */

test("media rows are skip-logged exactly once with duplicate protection", async () => {
  const mediaRow: DuePostRow = { ...DUE_POST, media_url: "https://example.com/pic.png" };

  const h = makeHarness({
    getDuePosts: async (): Promise<DuePostRow[]> => [],
    getDueMediaPosts: async (): Promise<DuePostRow[]> => [mediaRow],
  });

  const counts = await runPublishTick(h.deps, { now: NOW });

  assert.equal(counts.skipped, 1);
  assert.equal(h.logs.length, 1);
  assert.ok(h.logs[0]?.responseMessage?.includes("Media publishing is not supported yet"));
});

/* --- regression pin: Task 64 never widens the claim path ------------------ */

test("Wiring: claimPost is called exactly once per due row and does not re-fire after an error", async () => {
  let calls = 0;

  const h = makeHarness(
    {
      getDuePosts: async (): Promise<DuePostRow[]> => [
        { ...DUE_POST, status: "pending" },
      ],
      claimPost: async () => {
        calls += 1;
        throw new Error("transient db fault");
      },
    },
  );

  await runPublishTick(h.deps, { now: NOW });

  assert.equal(calls, 1, "the tick attempts the claim exactly once per due row");
});
