/**
 * GET/POST /api/cron/publish — the scheduler's automatic publishing tick.
 *
 * Called on a schedule by an external cron (QStash / cron-job.org / Vercel
 * Cron). Both methods run the same tick so any scheduler dialect works.
 *
 * SECURITY
 *  - Every request must carry `Authorization: Bearer <CRON_SECRET>`; the
 *    comparison is constant-time and FAIL CLOSED (503 when the secret is
 *    not configured, 401 otherwise). Nothing else in this file runs first,
 *    so an unauthorised caller can never trigger a publish or reach the
 *    database;
 *  - CRON_SECRET, FACEBOOK_APP_SECRET and the decrypted page token exist
 *    only in this server module: they never appear in a response body, a
 *    redirect URL or a log line (responses carry counts only);
 *  - the page token is opened by tokenCrypto (AES-256-GCM) immediately
 *    before use and travels only inside the Graph POST body.
 *
 * FLOW (all decision logic lives in the pure lib/social/publishLogic module,
 * which is what the unit tests exercise):
 *   auth -> heal interrupted rows from their outcome logs -> fetch due+pending
 *   -> per-post atomic claim -> decrypt -> Graph /{page-id}/feed ->
 *   publish_logs row FIRST -> scheduled_posts status second.
 *
 * HONESTY: this endpoint reports counts and records whatever the Graph API
 * actually answered. It never marks a post published without a real post id
 * from Facebook.
 */

import { NextRequest, NextResponse } from "next/server";

import {
  claimScheduledPost,
  getDueMediaPosts,
  getDueScheduledPosts,
  getPublishingPostIds,
  setScheduledPostStatus,
} from "@/lib/db/scheduled-posts";
import {
  getLatestPublishLogStatus,
  getLatestPublishLogMessage,
  hasPublishLogWithStatus,
  insertPublishLog,
  countFailedLogs,
} from "@/lib/db/publish-logs";
import { getSocialAccount } from "@/lib/db/social-accounts";
import {
  authoriseCron,
  buildFeedRequest,
  runPublishTick,
  summariseGraphError,
  type AccountRow,
  type DuePostRow,
  type PublishDeps,
  type PublishGraphResult,
} from "@/lib/social/publishLogic";
import { decryptToken } from "@/lib/social/tokenCrypto";

/** Bounds a single tick so one slow run cannot hold the scheduler hostage. */
const GRAPH_TIMEOUT_MS = 15_000;

/**
 * Posts the message to the Page via the official Graph feed endpoint.
 *
 * Never throws: every outcome (Graph error, HTTP oddity, network failure)
 * becomes a { ok: false, error } result the tick can log honestly. No token
 * or secret is included in any of those messages.
 */
function makePublishText(appSecret: string) {
  return async (input: {
    pageId: string;
    message: string;
    accessToken: string;
  }): Promise<PublishGraphResult> => {
    if (!appSecret) {
      return {
        ok: false,
        error: "Facebook publishing is not configured on this server (missing app secret).",
      };
    }

    const { url, body } = buildFeedRequest({ ...input, appSecret });

    try {
      const response = await fetch(url, {
        method: "POST",
        body,
        cache: "no-store",
        signal: AbortSignal.timeout(GRAPH_TIMEOUT_MS),
      });

      const data = (await response.json()) as {
        id?: unknown;
        error?: unknown;
      };

      // A real Facebook post id is the only acceptable success evidence.
      if (response.ok && typeof data.id === "string" && data.id.length > 0) {
        return { ok: true, postId: data.id };
      }

      // Pull the Graph error code out of the envelope if present (190,
      // 100, etc.) so the tick can classify retryable vs permanent without
      // parsing message text. Never forwarded — only used for classification.
      const errorCode: number | null =
        data.error &&
        typeof data.error === "object" &&
        typeof (data.error as { code?: unknown }).code === "number"
          ? ((data.error as { code: number }).code)
          : null;

      // An HTTP 5xx with no Graph envelope is a classic transient blip —
      // worth one retry. Any other non-coded failure: terminal (we cannot
      // prove otherwise, and retrying user-input faults forever is the
      // failure mode this endpoint must never have).
      const transientHttp = response.status >= 500 && response.status < 600;

      return {
        ok: false,
        error: summariseGraphError(
          data.error,
          `Facebook returned HTTP ${response.status} without a post id.`,
        ),
        code: errorCode,
        retryable: errorCode === null && transientHttp ? true : undefined,
      };
    } catch {
      // Deliberately generic: fetch errors can embed the request (with its
      // token), so none of their text is forwarded. A raw network/abort
      // error against Facebook is a transient class; the tick retries it
      // until the attempt budget runs out instead of condemning the post.
      return {
        ok: false,
        error: "Could not reach Facebook (network error or timeout).",
        retryable: true,
      };
    }
  };
}

/** Wires the pure tick to this server's database, crypto and Graph call. */
function buildDeps(): PublishDeps {
  return {
    // Neon returns generic records; the casts assert the documented column
    // shapes (schema-introspected: id/content/media_url/social_account_id,
    // platform/platform_user_id/access_token). The pure module — not this
    // wiring — is where those shapes are enforced and tested.
    getDuePosts: async (now, limit) =>
      (await getDueScheduledPosts(now, limit)) as unknown as DuePostRow[],
    // Task 16 (AUD-003): media rows ride their own bounded query so they
    // can never consume the text window's LIMIT slots.
    getDueMediaPosts: async (now, limit) =>
      (await getDueMediaPosts(now, limit)) as unknown as DuePostRow[],
    // Task 16 (AUD-005): `now` flows into the claim so it rechecks
    // scheduled_at atomically with the pending -> publishing flip.
    claimPost: async (id, now) =>
      (await claimScheduledPost(id, now)) as unknown as DuePostRow | null,
    getAccount: async (id) =>
      (await getSocialAccount(id)) as unknown as AccountRow | null,
    decrypt: (encrypted) => decryptToken(encrypted),
    publishText: makePublishText(process.env.FACEBOOK_APP_SECRET ?? ""),
    recordLog: async (input) => {
      await insertPublishLog({
        scheduledPostId: input.postId,
        platform: "facebook",
        status: input.status,
        responseMessage: input.responseMessage,
        published: input.published,
      });
    },
    setPostStatus: (id, status) => setScheduledPostStatus(id, status),
    getPublishingPostIds: () => getPublishingPostIds(),
    getLatestLogStatus: (postId) => getLatestPublishLogStatus(postId),
    getLatestLogMessage: (postId) => getLatestPublishLogMessage(postId),
    hasLogWithStatus: (postId, status) => hasPublishLogWithStatus(postId, status),
    countFailedLogs: (postId) => countFailedLogs(postId),
  };
}

async function handle(request: NextRequest): Promise<Response> {
  // Authorisation FIRST: nothing below runs without the cron secret.
  const auth = authoriseCron(
    request.headers.get("authorization"),
    process.env.CRON_SECRET,
  );

  if (!auth.ok) {
    // The message never echoes what was sent or what the secret is.
    return NextResponse.json(
      { success: false, error: auth.message },
      { status: auth.status },
    );
  }

  try {
    const counts = await runPublishTick(buildDeps());

    // Counts only: no post content, no account names, no tokens.
    return NextResponse.json({ success: true, ...counts });
  } catch (error) {
    // Database-level failure. Log a bounded, redacted summary server-side
    // and return a generic sentence — details (which could contain a
    // connection string) stay in the server log only.
    const raw = error instanceof Error ? error.message : "unknown error";
    console.error(
      "[Supreme AI] Cron publish tick failed:",
      raw
        .replace(/postgres(?:ql)?:\/\/\S+/gi, "[db]")
        .replace(/\s+/g, " ")
        .slice(0, 300),
    );

    return NextResponse.json(
      { success: false, error: "The publishing tick failed." },
      { status: 500 },
    );
  }
}

/** Vercel Cron invokes GET by default. */
export async function GET(request: NextRequest): Promise<Response> {
  return handle(request);
}

/** QStash, cron-job.org and similar services invoke POST by default. */
export async function POST(request: NextRequest): Promise<Response> {
  return handle(request);
}
