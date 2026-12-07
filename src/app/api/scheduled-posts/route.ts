
import { NextResponse } from "next/server";
import { sql } from "@/lib/db";
import { resolveUserId } from "@/lib/server/session";
import {
  CONTENT_LIMIT_MESSAGE,
  contentOverLimit,
  invalidBodyShape,
  mediaUrlError,
  scheduleLeadError,
  statusFieldError,
  validateAccountSelection,
} from "@/lib/social/scheduledPostRequest";
import {
  createRateLimiter,
  evaluateOrigin,
  getClientKey,
  loadGuardConfig,
  rateLimitHeaders,
} from "@/lib/server/requestGuard";

/**
 * Hard per-client ceiling for post-creation attempts per minute (Task 7
 * of the security hardening): scheduling a post is a deliberate human
 * action, so ten per minute is already generous — and it bounds how
 * often one client can drive the ownership lookup and the INSERT.
 */
const SCHEDULED_POST_PER_CLIENT_MINUTE_CAP = 10;

/** Shared across requests so the counters survive between calls. */
const guardConfig = loadGuardConfig(process.env);

/**
 * Dedicated limiter: these buckets are entirely separate from the
 * Facebook OAuth start and callback limiters — each route constructs
 * its own instance, so exhausting one never touches the others.
 */
const limiter = createRateLimiter({
  perClient: Math.min(guardConfig.perClientPerMinute, SCHEDULED_POST_PER_CLIENT_MINUTE_CAP),
  global: guardConfig.globalPerMinute,
});

export async function GET(request: Request) {
  try {
    const userId = await resolveUserId(request.headers);

    if (userId === null) {
      // Fail closed (Task 23): no validated session, no identity — the
      // query below never runs without a real user id.
      return NextResponse.json(
        { success: false, message: "Authentication required" },
        { status: 401 }
      );
    }

    const posts = await sql`
      SELECT *
      FROM scheduled_posts
      WHERE user_id = ${userId}
      ORDER BY scheduled_at ASC
    `;

    return NextResponse.json({ success: true, posts });
  } catch {
    return NextResponse.json(
      { success: false, message: "Failed to fetch posts" },
      { status: 500 }
    );
  }
}

export async function POST(request: Request) {
  // Origin gate FIRST (Task 24): the shared request-guard policy decides —
  // exact ALLOWED_ORIGINS match, development loopback, or production
  // same-origin (a missing Origin means a non-browser client and passes,
  // by that same policy). A rejected origin stops here: before the rate
  // limit spends quota, before identity resolution, before the body is
  // parsed and before any database write.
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

  // Rate limit NEXT (Task 7): before identity resolution, before the
  // body is parsed and before any database write — a rejected request
  // costs one map lookup and nothing else. Allowed requests continue
  // into the unchanged validation and scheduling flow below.
  const decision = limiter.check(getClientKey(request.headers));

  if (!decision.allowed) {
    // Logged without any client-supplied payload, like the other routes.
    console.warn("[Supreme AI] Rate limit hit on /api/scheduled-posts.");
    return NextResponse.json(
      {
        success: false,
        message: "You are creating posts too quickly. Please wait a moment and try again.",
      },
      { status: 429, headers: rateLimitHeaders(decision) },
    );
  }

  const userId = await resolveUserId(request.headers);

  if (userId === null) {
    // Fail closed (Task 23): without a validated session there is no
    // identity to scope the write to — refuse before parsing the body
    // or touching the database.
    return NextResponse.json(
      { success: false, message: "Authentication required" },
      { status: 401 },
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

  // Task 16: whole-body shape gate — a parsed body must be a JSON
  // object. null, arrays, strings, numbers and booleans are rejected
  // here, before ANY field-level validation and before any database
  // statement below (the parse guard above only proves the bytes were
  // valid JSON, not that the value is an object).
  if (invalidBodyShape(body)) {
    return NextResponse.json(
      { success: false, message: "Invalid request body" },
      { status: 400 }
    );
  }

  // Task 14 (audit gap D3): status is server-controlled — the INSERT
  // below never takes a status column (the column default assigns the
  // initial value, req 7). A body carrying its own "status" property
  // is rejected here by key presence, whatever the value, and before
  // ANY database statement below. Bodies without status are untouched.
  const statusError = statusFieldError(body);
  if (statusError !== null) {
    return NextResponse.json(
      { success: false, message: statusError },
      { status: 400 }
    );
  }

  const { content, media_url, scheduled_at, social_account_id } = body ?? {};

  if (typeof content !== "string" || !content.trim()) {
    return NextResponse.json(
      { success: false, message: "Content is required" },
      { status: 400 }
    );
  }

  // Server-side content cap (Task 10): the type check above has
  // guaranteed a string, and this runs before ANY database statement
  // below (ownership lookup and INSERT).
  if (contentOverLimit(content)) {
    return NextResponse.json(
      { success: false, message: CONTENT_LIMIT_MESSAGE },
      { status: 400 }
    );
  }

  if (typeof scheduled_at !== "string" || isNaN(Date.parse(scheduled_at))) {
    return NextResponse.json(
      { success: false, message: "A valid scheduled time is required" },
      { status: 400 }
    );
  }

  if (Date.parse(scheduled_at) <= Date.now()) {
    return NextResponse.json(
      { success: false, message: "Scheduled time must be in the future" },
      { status: 400 }
    );
  }

  // Task 13 (audit gap D7): the one-minute scheduling buffer. The two
  // checks above keep their exact messages; this one catches times that
  // ARE in the future but less than 60 seconds out — evaluated against
  // SERVER time only (the helper defaults to Date.now(); no client
  // clock is ever read), and before any database statement below.
  const leadError = scheduleLeadError(scheduled_at);
  if (leadError !== null) {
    return NextResponse.json(
      { success: false, message: leadError },
      { status: 400 }
    );
  }

  if (media_url != null && typeof media_url !== "string") {
    return NextResponse.json(
      { success: false, message: "Invalid media URL" },
      { status: 400 }
    );
  }

  // Task 11 (audit gap D4): any supplied media URL must be a
  // well-formed HTTPS URL — HTTP, other schemes and malformed values
  // are rejected here, before ANY database statement below. Absent and
  // null stay allowed (nullable behaviour, unchanged).
  const mediaError = mediaUrlError(media_url);
  if (mediaError !== null) {
    return NextResponse.json(
      { success: false, message: mediaError },
      { status: 400 }
    );
  }
  
  if (
  social_account_id != null &&
  (
    typeof social_account_id !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(social_account_id)
  )
) {
  return NextResponse.json(
    { success: false, message: "Invalid social account ID" },
    { status: 400 }
  );
}

  try {
    // Ownership + platform gate: the row must exist FOR THIS USER, and
    // only Facebook may be scheduled — Instagram connection exists but
    // Instagram publishing does not. The lookup is scoped by user_id, so
    // a foreign id is indistinguishable from a missing one (both answer
    // with the same message). Instagram posts are rejected here even if
    // a client bypasses the composer's own filter.
    if (social_account_id != null) {
      const owned = await sql`
        SELECT platform
        FROM social_accounts
        WHERE id = ${social_account_id}::uuid
          AND user_id = ${userId}
      `;

      const row = owned[0] as { platform: string } | undefined;
      const verdict = validateAccountSelection(row ?? null);

      if (!verdict.ok) {
        return NextResponse.json(
          { success: false, message: verdict.message },
          { status: 400 }
        );
      }
    }

    const result = await sql`
      INSERT INTO scheduled_posts
      (user_id, content, media_url, scheduled_at, social_account_id)
      VALUES (
        ${userId},
        ${content.trim()},
        ${media_url || null},
        ${scheduled_at},
        ${social_account_id || null}
      )
      RETURNING *
    `;

    return NextResponse.json(
      { success: true, post: result[0] },
      { status: 201 }
    );
  } catch {
    return NextResponse.json(
      { success: false, message: "Failed to create post" },
      { status: 500 }
    );
  }
}
