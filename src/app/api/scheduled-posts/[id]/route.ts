
import { NextResponse } from "next/server";
import { sql } from "@/lib/db";
import { resolveUserId } from "@/lib/server/session";
import {
  createRateLimiter,
  evaluateOrigin,
  getClientKey,
  loadGuardConfig,
  rateLimitHeaders,
} from "@/lib/server/requestGuard";
import {
  CONTENT_LIMIT_MESSAGE,
  contentOverLimit,
  invalidBodyShape,
  mediaUrlError,
  scheduleLeadError,
  statusFieldError,
} from "@/lib/social/scheduledPostRequest";

type RouteContext = {
  params: Promise<{ id: string }>;
};

/**
 * Hard per-client ceiling for update attempts per minute (Task 8 of the
 * security hardening): edits are frequent-but-deliberate actions, so
 * twenty per minute is generous — and it bounds how often one client can
 * drive the UPDATE (and the identity lookup in front of it).
 */
const SCHEDULED_POST_PATCH_PER_CLIENT_MINUTE_CAP = 20;

/** Shared across requests so the counters survive between calls. */
const guardConfig = loadGuardConfig(process.env);

/**
 * Dedicated PATCH limiter: this bucket is separate from the POST
 * limiter (../route.ts) and from both Facebook OAuth limiters — each
 * route constructs its own instance, so exhausting one never touches
 * the others. Used ONLY by PATCH; DELETE below has its own limiter.
 */
const limiter = createRateLimiter({
  perClient: Math.min(
    guardConfig.perClientPerMinute,
    SCHEDULED_POST_PATCH_PER_CLIENT_MINUTE_CAP,
  ),
  global: guardConfig.globalPerMinute,
});

/**
 * Hard per-client ceiling for deletion attempts per minute (Task 9 of
 * the security hardening): deletes are destructive and irreversible, so
 * ten per minute is deliberately tight — and it bounds how often one
 * client can drive the DELETE below (and its identity lookup).
 */
const SCHEDULED_POST_DELETE_PER_CLIENT_MINUTE_CAP = 10;

/**
 * Dedicated DELETE limiter — a fifth, fully separate bucket: not the
 * PATCH limiter above, not the POST limiter in ../route.ts, and not
 * either Facebook OAuth route's limiter (every route constructs its
 * own instance). Used ONLY by DELETE.
 */
const deleteLimiter = createRateLimiter({
  perClient: Math.min(
    guardConfig.perClientPerMinute,
    SCHEDULED_POST_DELETE_PER_CLIENT_MINUTE_CAP,
  ),
  global: guardConfig.globalPerMinute,
});

const isUuid = (value: string) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);

export async function PATCH(request: Request, context: RouteContext) {
  try {
    // Origin gate FIRST (Task 24): the shared request-guard policy decides
    // (exact ALLOWED_ORIGINS match, development loopback, or production
    // same-origin; a missing Origin means a non-browser client and passes
    // by that same policy). A rejected origin stops here: before the rate
    // limit spends quota, before params resolution, identity resolution,
    // body parsing and the UPDATE.
    const originDecision = evaluateOrigin({
      origin: request.headers.get("origin"),
      host: request.headers.get("host"),
      config: guardConfig,
    });

    if (!originDecision.allowed) {
      return NextResponse.json(
        {
          success: false,
          message: "This origin is not allowed to use the scheduler API.",
        },
        { status: 403 },
      );
    }

    // Rate limit NEXT (Task 8): before params resolution, identity
    // resolution, body parsing and the UPDATE — a rejected request
    // costs one map lookup and nothing else. Allowed requests continue
    // into the unchanged validation and update flow below.
    const decision = limiter.check(getClientKey(request.headers));

    if (!decision.allowed) {
      // Logged without any client-supplied payload, like the other routes.
      console.warn("[Supreme AI] Rate limit hit on /api/scheduled-posts/[id].");
      return NextResponse.json(
        {
          success: false,
          message: "You are updating posts too quickly. Please wait a moment and try again.",
        },
        { status: 429, headers: rateLimitHeaders(decision) },
      );
    }

    const { id } = await context.params;
    const userId = await resolveUserId(request.headers);

    if (userId === null) {
      // Fail closed (Task 23): no validated session, no identity — the
      // UPDATE below never runs without a real user id.
      return NextResponse.json(
        { success: false, message: "Authentication required" },
        { status: 401 }
      );
    }

    if (!isUuid(id)) {
      return NextResponse.json(
        { success: false, message: "Invalid post ID" },
        { status: 400 }
      );
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json(
        { success: false, message: "Invalid JSON body" },
        { status: 400 }
      );
    }

    // Task 16: whole-body shape gate — now the SAME shared predicate
    // POST uses, so the shape rule lives in one tested place. A parsed
    // body must be a JSON object (null, arrays and every other
    // primitive are rejected), before any field-level validation and
    // before the UPDATE below. Status and message are unchanged.
    if (invalidBodyShape(body)) {
      return NextResponse.json(
        { success: false, message: "Invalid request body" },
        { status: 400 }
      );
    }

    // Task 14 (audit gap D3): a client must never supply or change
    // status — detection is by own-key presence (never by value), so
    // pending, publishing, published, failed, unknown strings, null,
    // numbers and objects are all rejected here, before the UPDATE
    // below. Requests that omit status keep their existing behaviour.
    const statusError = statusFieldError(body);
    if (statusError !== null) {
      return NextResponse.json(
        { success: false, message: statusError },
        { status: 400 }
      );
    }

    const { content, scheduled_at, media_url } = body;

    if (content !== undefined && (typeof content !== "string" || !content.trim())) {
      return NextResponse.json(
        { success: false, message: "Invalid content" },
        { status: 400 }
      );
    }

    // Server-side content cap (Task 10): content is a string here (or
    // absent, which is never over the limit), and this runs before the
    // UPDATE below.
    if (contentOverLimit(content)) {
      return NextResponse.json(
        { success: false, message: CONTENT_LIMIT_MESSAGE },
        { status: 400 }
      );
    }

    if (scheduled_at !== undefined &&
      (typeof scheduled_at !== "string" || isNaN(Date.parse(scheduled_at)) ||
       Date.parse(scheduled_at) <= Date.now())) {
      return NextResponse.json(
        { success: false, message: "Invalid scheduled time" },
        { status: 400 }
      );
    }

    // Task 13 (audit gap D7): the one-minute scheduling buffer for
    // optional updates — the block above keeps its exact message; this
    // catches future times less than 60 seconds out, evaluated against
    // SERVER time only, and before the UPDATE below. An absent
    // scheduled_at stays allowed (field not provided).
    if (scheduled_at !== undefined) {
      const leadError = scheduleLeadError(scheduled_at);
      if (leadError !== null) {
        return NextResponse.json(
          { success: false, message: leadError },
          { status: 400 }
        );
      }
    }

    if (media_url !== undefined && media_url !== null &&
      typeof media_url !== "string") {
      return NextResponse.json(
        { success: false, message: "Invalid media URL" },
        { status: 400 }
      );
    }

    // Task 11 (audit gap D4): any supplied media URL must be a
    // well-formed HTTPS URL — HTTP, other schemes and malformed values
    // are rejected here, before the UPDATE below. Absent and null stay
    // allowed (null keeps meaning "clear the media").
    const mediaError = mediaUrlError(media_url);
    if (mediaError !== null) {
      return NextResponse.json(
        { success: false, message: mediaError },
        { status: 400 }
      );
    }

    if (![content, scheduled_at, media_url].some(
      (value) => value !== undefined
    )) {
      return NextResponse.json(
        { success: false, message: "No fields provided for update" },
        { status: 400 }
      );
    }

    // Task 16 (pending-only editing): the row may be edited only while it
    // is still `pending` — publishing/published/failed rows are immutable
    // from this API. The status gate lives INSIDE the UPDATE's WHERE
    // clause, so it is atomic with the write: no window exists between a
    // check and the update for the cron tick to flip the status
    // underneath us. Clients still cannot supply status at all (Task 14's
    // own-key guard runs far above).
    const result = await sql`
      UPDATE scheduled_posts
      SET
        content = COALESCE(${content === undefined ? null : content.trim()}, content),
        scheduled_at = COALESCE(${scheduled_at ?? null}, scheduled_at),
        media_url = CASE
          WHEN ${media_url === undefined} THEN media_url
          ELSE ${media_url ?? null}
        END
      WHERE id = ${id}::uuid
      AND user_id = ${userId}
      AND status = 'pending'
      RETURNING *
    `;

    if (result.length === 0) {
      // Classify the miss WITHOUT weakening the ownership gate: the row
      // must exist FOR THIS USER or the answer is the same
      // indistinguishable 404 as before (unknown id and foreign id stay
      // identical). Only an owned row that is simply no longer pending
      // earns the distinct 409 below.
      const owned = await sql`
        SELECT id
        FROM scheduled_posts
        WHERE id = ${id}::uuid
          AND user_id = ${userId}
        LIMIT 1
      `;

      if (owned.length > 0) {
        return NextResponse.json(
          { success: false, message: "Only pending posts can be edited" },
          { status: 409 }
        );
      }

      return NextResponse.json(
        { success: false, message: "Post not found" },
        { status: 404 }
      );
    }

    return NextResponse.json({ success: true, post: result[0] });
  } catch {
    return NextResponse.json(
      { success: false, message: "Failed to update post" },
      { status: 500 }
    );
  }
}

export async function DELETE(request: Request, context: RouteContext) {
  try {
    // Origin gate FIRST (Task 24): the shared request-guard policy decides
    // (exact ALLOWED_ORIGINS match, development loopback, or production
    // same-origin; a missing Origin means a non-browser client and passes
    // by that same policy). A rejected origin stops here: before the rate
    // limit spends quota, before params resolution, identity resolution
    // and the DELETE.
    const originDecision = evaluateOrigin({
      origin: request.headers.get("origin"),
      host: request.headers.get("host"),
      config: guardConfig,
    });

    if (!originDecision.allowed) {
      return NextResponse.json(
        {
          success: false,
          message: "This origin is not allowed to use the scheduler API.",
        },
        { status: 403 },
      );
    }

    // Rate limit NEXT (Task 9): before params resolution, identity
    // resolution and the DELETE — a rejected request costs one map
    // lookup and nothing else. Allowed requests continue into the
    // unchanged deletion flow below.
    const decision = deleteLimiter.check(getClientKey(request.headers));

    if (!decision.allowed) {
      // Logged without any client-supplied payload, like the other routes.
      console.warn("[Supreme AI] Rate limit hit on DELETE /api/scheduled-posts/[id].");
      return NextResponse.json(
        {
          success: false,
          message: "You are deleting posts too quickly. Please wait a moment and try again.",
        },
        { status: 429, headers: rateLimitHeaders(decision) },
      );
    }

    const { id } = await context.params;
    const userId = await resolveUserId(request.headers);

    if (userId === null) {
      // Fail closed (Task 23): no validated session, no identity — the
      // DELETE below never runs without a real user id.
      return NextResponse.json(
        { success: false, message: "Authentication required" },
        { status: 401 }
      );
    }

    if (!isUuid(id)) {
      return NextResponse.json(
        { success: false, message: "Invalid post ID" },
        { status: 400 }
      );
    }

    const result = await sql`
      DELETE FROM scheduled_posts
      WHERE id = ${id}::uuid
      AND user_id = ${userId}
      RETURNING id
    `;

    if (result.length === 0) {
      return NextResponse.json(
        { success: false, message: "Post not found" },
        { status: 404 }
      );
    }

    return NextResponse.json({ success: true, message: "Post deleted" });
  } catch {
    return NextResponse.json(
      { success: false, message: "Failed to delete post" },
      { status: 500 }
    );
  }
}
