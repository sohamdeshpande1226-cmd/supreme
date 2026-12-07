/**
 * Server-side decision logic for creating a scheduled post against a
 * connected account.
 *
 * The route owns the database lookup (scoped to the current user) and
 * calls this function with the row it found — or null when no row exists
 * for that user. Keeping the decision pure means the ownership and
 * platform rules are unit-tested without a database.
 *
 * Honest by construction: a miss and a foreign id produce the SAME
 * message, so an attacker cannot probe which account ids exist, and the
 * platform message states only what is actually implemented — Facebook
 * publishing today, Instagram connection-only.
 */

export type AccountSelection =
  | { ok: true; platform: string }
  | { ok: false; message: string };

/**
 * May this looked-up account be attached to a new scheduled post?
 *
 * @param account The row found with `WHERE id = ? AND user_id = ?`, or
 *   null when the id does not exist for this user (never found) — both
 *   cases are rejected with one indistinguishable message.
 */
export function validateAccountSelection(
  account: { platform: string } | null | undefined,
): AccountSelection {
  if (!account) {
    return {
      ok: false,
      message: "The selected social account was not found.",
    };
  }

  if (account.platform !== "facebook") {
    const name =
      account.platform.length > 0
        ? account.platform.charAt(0).toUpperCase() + account.platform.slice(1)
        : "That platform";

    return {
      ok: false,
      message: `${name} publishing is not available yet. Choose a Facebook account.`,
    };
  }

  return { ok: true, platform: account.platform };
}

/**
 * Server-side cap on scheduled-post content (Task 10 of the security
 * hardening): the composer's own limit is advisory — the server must
 * bound what it stores and what a direct API caller can push through,
 * on POST and PATCH alike.
 *
 * Counted in JavaScript string length (UTF-16 code units), the same
 * measure the routes validate with.
 */
export const MAX_POST_CONTENT_LENGTH = 5000;

/** The exact 400 message both routes return when the cap is exceeded. */
export const CONTENT_LIMIT_MESSAGE =
  `Content exceeds the maximum of ${MAX_POST_CONTENT_LENGTH} characters`;

/**
 * True only when a STRING is longer than the cap.
 *
 * Takes `unknown` on purpose (Task 10 requirement): a non-string body
 * value can never throw here — it is simply not over the limit, and
 * each route's existing type check rejects it first with its original
 * message ("Content is required" / "Invalid content"). Missing content
 * (undefined) is likewise never over the limit: PATCH reads that as
 * "field not provided".
 */
export function contentOverLimit(content: unknown): boolean {
  return typeof content === "string" && content.length > MAX_POST_CONTENT_LENGTH;
}

/** The 400 message when a media URL is not a well-formed URL at all. */
export const INVALID_MEDIA_URL_MESSAGE = "Invalid media URL";

/** The 400 message when a well-formed URL simply is not HTTPS. */
export const MEDIA_URL_HTTPS_MESSAGE = "Media URL must be a valid HTTPS URL";

/**
 * Server-side maximum length for a media URL (Task 12): 2048
 * characters — comfortably above any real CDN link (signed URLs with
 * long query strings typically stay under ~2000) while capping what a
 * client can push through either write path.
 */
export const MAX_MEDIA_URL_LENGTH = 2048;

/** The 400 message when a media URL exceeds MAX_MEDIA_URL_LENGTH. */
export const MEDIA_URL_LENGTH_MESSAGE =
  `Media URL exceeds the maximum length of ${MAX_MEDIA_URL_LENGTH} characters`;

/** The 400 message when a media URL carries embedded userinfo. */
export const MEDIA_URL_CREDENTIALS_MESSAGE =
  "Media URL must not contain embedded username or password credentials";

/**
 * Full verdict on a supplied media_url — the ONE pure validation
 * function both write paths (POST INSERT and PATCH UPDATE) rely on
 * (Tasks 11 + 12). Returns null when the value may be stored,
 * otherwise the 400 message to answer with.
 *
 * Rules, in order:
 *  1. `undefined` / `null` → null: no media supplied — the routes keep
 *     their existing nullable behaviour untouched (clearing with null
 *     on PATCH stays allowed);
 *  2. non-string → rejected with the routes' original message, and it
 *     can never throw (the parameter is `unknown` on purpose);
 *  3. longer than MAX_MEDIA_URL_LENGTH → rejected (length is checked
 *     before parsing, so a huge string is never fed to the parser);
 *  4. not parseable as a URL → rejected as malformed;
 *  5. protocol other than `https:` → rejected (Task 11, unchanged):
 *     HTTP, javascript:, data:, ftp:, ... all fail here;
 *  6. non-empty username or password userinfo → rejected — HTTPS links
 *     with embedded credentials leak secrets into storage and logs.
 *
 * Pure and dependency-free, so every case above is unit-testable
 * without a database or a request.
 */
export function mediaUrlError(mediaUrl: unknown): string | null {
  if (mediaUrl === undefined || mediaUrl === null) return null;

  if (typeof mediaUrl !== "string") return INVALID_MEDIA_URL_MESSAGE;

  if (mediaUrl.length > MAX_MEDIA_URL_LENGTH) return MEDIA_URL_LENGTH_MESSAGE;

  let parsed: URL;
  try {
    parsed = new URL(mediaUrl);
  } catch {
    return INVALID_MEDIA_URL_MESSAGE;
  }

  if (parsed.protocol !== "https:") return MEDIA_URL_HTTPS_MESSAGE;

  if (parsed.username !== "" || parsed.password !== "") {
    return MEDIA_URL_CREDENTIALS_MESSAGE;
  }

  return null;
}

/**
 * Minimum lead time before a post may be scheduled (Task 13, audit gap
 * D7): the composer has enforced this same one-minute buffer
 * client-side (schedulerLogic MIN_LEAD_MS) — the server must not trust
 * it. Matches the frontend constant exactly.
 */
export const MIN_SCHEDULE_LEAD_MS = 60_000;

/** The 400 message for any scheduled_at inside the one-minute buffer. */
export const SCHEDULE_LEAD_MESSAGE =
  "Scheduled time must be at least 60 seconds in the future";

/**
 * The ONE shared pure helper for the 60-second minimum (Task 13).
 * Returns null when `scheduledAt` is a parseable time at least
 * MIN_SCHEDULE_LEAD_MS ahead of `nowMs`, otherwise the 400 message.
 *
 * - `nowMs` is injectable with a default of SERVER time, so tests pin
 *   the boundary deterministically (no flaky clocks) while production
 *   callers pass no argument — a client-supplied "current time" is
 *   never read anywhere (Task req 3);
 * - boundary: past, exactly now and 1–59 999 ms ahead are rejected;
 *   exactly 60 000 ms ahead and anything later is accepted;
 * - non-string and malformed input can never throw (req 7) — they are
 *   rejected here defensively. The routes answer those cases earlier,
 *   each with its own preserved message ("A valid scheduled time is
 *   required" / "Scheduled time must be in the future" / "Invalid
 *   scheduled time"), so those branches never surface from a route.
 */
export function scheduleLeadError(
  scheduledAt: unknown,
  nowMs: number = Date.now(),
): string | null {
  if (typeof scheduledAt !== "string") return SCHEDULE_LEAD_MESSAGE;

  const parsedAt = Date.parse(scheduledAt);
  if (Number.isNaN(parsedAt)) return SCHEDULE_LEAD_MESSAGE;

  return parsedAt < nowMs + MIN_SCHEDULE_LEAD_MS ? SCHEDULE_LEAD_MESSAGE : null;
}

/**
 * The 400 message for any body that carries its own "status" property
 * (Task 14, audit gap D3): status is written ONLY by the server — the
 * INSERT's column default at creation and the internal cron/publishing
 * flow (src/lib/db/scheduled-posts.ts) afterwards — so a client-supplied
 * value is never accepted on either write route.
 */
export const STATUS_FORBIDDEN_MESSAGE =
  "Status cannot be supplied by the client";

/**
 * The shared pure guard against client-supplied status (Task 14).
 * Returns null when the body does NOT carry its own "status" property —
 * omitted status keeps its existing behaviour on both routes (req 9) —
 * otherwise the 400 message.
 *
 * Detection is by OWN-PROPERTY PRESENCE (req 4), never by value: the
 * key alone decides, so pending, publishing, published, failed, any
 * unknown string, null, numbers, objects and even an explicit
 * `status: undefined` are all rejected identically (req 3).
 *
 * Never throws: non-object bodies (primitives, null) simply have no
 * own "status" key and pass through to the routes' other checks; JSON
 * arrays are objects without the key.
 */
export function statusFieldError(body: unknown): string | null {
  if (typeof body !== "object" || body === null) return null;

  return Object.hasOwn(body, "status") ? STATUS_FORBIDDEN_MESSAGE : null;
}

/**
 * The whole-body SHAPE gate (Task 16): a scheduled-post write route
 * only ever accepts a JSON OBJECT body. `await request.json()` proves
 * the bytes were valid JSON — it can still legally produce null, an
 * array, a string, a number or a boolean, every one of which is
 * meaningless as a request body here. Both write routes call this ONE
 * predicate immediately after parsing and answer 400 before any
 * field-level validation and before any database statement.
 *
 * True when the body must be REJECTED; false for a plain object
 * (arrays are objects in JavaScript, so they are excluded explicitly).
 * Takes `unknown` and never throws, like the other guards in this
 * module. The 400 message ("Invalid request body") is written inline
 * in each route — the same convention as the "Invalid JSON body"
 * parse guard it sits next to, and byte-for-byte the message PATCH
 * has always answered with.
 */
export function invalidBodyShape(body: unknown): boolean {
  return body === null || typeof body !== "object" || Array.isArray(body);
}
