/**
 * Pure publishing logic for the scheduler's cron tick.
 *
 * Everything in this module is I/O-free: database access, the Graph API call
 * and token decryption arrive as injected dependencies, so the whole flow —
 * claim, publish, log, status transition — is unit-testable on Node's test
 * runner without a network or a database (see tests/publish-logic.test.ts).
 *
 * Guarantees this module is written to uphold:
 *
 *  - DUPLICATE PREVENTION. A post is only ever published after a successful
 *    atomic claim (pending -> publishing). Losing that race means another
 *    instance owns the post; the tick skips it and never calls Facebook.
 *  - MEDIA CANNOT STARVE TEXT (Task 16, AUD-003). Due media rows are
 *    fetched and skip-logged through their OWN bounded query; the text
 *    window's LIMIT only ever sees text posts, so a backlog of media can
 *    never crowd the text posts behind it out of the tick.
 *  - LOG BEFORE STATUS. The outcome log is written before the status flips,
 *    so a crash in between is recoverable: the next tick sees the terminal
 *    log and heals the status. The reverse order would lose the outcome.
 *  - NO BLIND RECOVERY. A 'publishing' post WITHOUT a terminal log is left
 *    untouched — it may be another instance's in-flight attempt, and a
 *    wrong auto-republish is worse than a row that needs a manual check.
 *  - HONEST FAILURES. Every failure path records why, in words, without
 *    ever echoing an access token, app secret or cron secret.
 */

import { createHmac, timingSafeEqual } from "node:crypto";

/** Graph API version used for publishing (matches the OAuth routes). */
export const GRAPH_VERSION = "v25.0";

/** How many due posts one tick will attempt, in age order. */
export const MAX_POSTS_PER_TICK = 10;

/**
 * How many due media rows one tick may scan for skip-logging (Task 16,
 * AUD-003). Deliberately its own bound: this governs the dedicated media
 * query only, so media work can never consume — or slow down — the text
 * window's LIMIT.
 */
export const MEDIA_SKIP_SCAN_LIMIT = 20;

/** Stored verbatim in publish_logs when a due post carries media. */
export const MEDIA_SKIP_MESSAGE =
  "Media publishing is not supported yet, so this post was left scheduled. Publish it as text, or wait for media support.";

/**
 * How many publish attempts we permit before a post is failed for good.
 * Counts the ATTEMPTS INCLUDING THIS ONE. Derived from publish_logs (the
 * durable per-post history), so retries survive a tick restart without
 * needing a bumped schema.
 *
 * 3 = initial attempt + 2 retries.
 */
export const MAX_PUBLISH_ATTEMPTS = 3;

/** Result of the expiry check the publish path applies to a stored token. */
export type TokenExpiryState = "valid" | "expired" | "unknown";

/**
 * Recorded as the failure reason when the account's stored token is
 * expired (or its expiry cannot be read). Carries no secret material —
 * it says only what the user must do: reconnect the account.
 */
export const TOKEN_EXPIRED_MESSAGE =
  "The connected Facebook account needs to be reconnected - its stored token has expired. Nothing was published.";

/**
 * Recorded when the token's stored expiry is missing/unparseable.
 * We NEVER treat missing metadata as indefinite validity — the
 * user must reconnect so the platform can re-stamp an expiry.
 */
export const TOKEN_UNKNOWN_MESSAGE =
  "The connected Facebook account could not verify its stored token. Reconnect it so the platform can re-stamp an expiry. Nothing was published.";

/**
 * Task 36 — is the account's stored token valid, expired or usable?
 *
 * Meta only ever issues two lifetimes for user tokens: short (no
 * `expires_in` in the exchange response) and long (~60 days).
 * Tokens whose expiry never made it into the row from the connect
 * flow (older saves, or a record that pre-dates Task 36) get NO
 * indefinite trust here —
 *
 *  - a FUTURE timestamp is "valid" and publishing proceeds;
 *  - a timestamp at or before `now` is "expired" and the Graph call is
 *    never made;
 *  - null / undefined is "unknown" — NOT "valid". A missing stamp means
 *    we cannot tell whether the token is days or years old and must
 *    not assume either. The user is asked to reconnect so the platform
 *    re-stamps the expiry;
 *  - a value that cannot be parsed as a timestamp is "expired" —
 *    fail closed: if the expiry cannot be verified, the token is never
 *    sent to Facebook.
 *
 * Accepts anything the row lookup could hand over: an ISO string
 * (TEXT column), a Date (timestamp column), or null.
 */
export function tokenExpiryState(
  expiresAt: string | Date | null | undefined,
  now: Date,
): TokenExpiryState {
  if (expiresAt === null || expiresAt === undefined) return "unknown";

  const parsed = expiresAt instanceof Date ? expiresAt : new Date(expiresAt);
  if (Number.isNaN(parsed.getTime())) return "expired";

  return parsed.getTime() <= now.getTime() ? "expired" : "valid";
}

export interface CronAuthResult {
  ok: boolean;
  /** HTTP status the endpoint should answer with when not ok. */
  status: number;
  /** Safe to return to the caller — never contains secret material. */
  message: string;
}

/**
 * Checks `Authorization: Bearer <CRON_SECRET>` in constant time.
 *
 * Fail-closed: with no configured secret the endpoint refuses everyone
 * (503) rather than falling back to an open endpoint.
 */
export function authoriseCron(
  authorizationHeader: string | null,
  secret: string | undefined,
): CronAuthResult {
  if (!secret) {
    return {
      ok: false,
      status: 503,
      message: "Scheduled publishing is not configured on this server.",
    };
  }

  const expected = Buffer.from(`Bearer ${secret}`, "utf8");
  const provided = Buffer.from(authorizationHeader ?? "", "utf8");

  // timingSafeEqual throws on length mismatch, so lengths are checked first.
  // The header's length leaks nothing an attacker can use against a 64-char
  // random secret.
  if (
    provided.length !== expected.length ||
    !timingSafeEqual(provided, expected)
  ) {
    return { ok: false, status: 401, message: "Unauthorized." };
  }

  return { ok: true, status: 200, message: "" };
}

/** One row of scheduled_posts as the tick sees it. */
export interface DuePostRow {
  id: string;
  content: string;
  media_url: string | null;
  scheduled_at: string | Date;
  social_account_id: string | null;
  status: string | null;
}

/** One row of social_accounts as the tick sees it. */
export interface AccountRow {
  id: string;
  platform: string;
  platform_user_id: string | null;
  /** Sealed `v1:...` payload — decrypted only through the injected `decrypt`. */
  access_token: string | null;
  /**
   * ISO timestamp (or Date) for when the stored token should be treated
   * as stale (Task 36). Optional so older fixtures keep working; a row
   * WITHOUT an expiry is published as before — never treated as expired.
   */
  token_expires_at?: string | Date | null;
}

export type PublishGraphResult =
  | { ok: true; postId: string }
  | {
      ok: false;
      error: string;
      /** Graph API error code when the failure came from Facebook, if present. */
      code?: number | null;
      /** Explicit retryability decision from the transport layer. */
      retryable?: boolean;
    };

/** True when the failure at hand can be retried next tick. */
export function isRetryableFailure(result: PublishGraphResult): boolean {
  if (result.ok) return false;
  if (result.retryable === true) return true;
  if (result.retryable === false) return false;

  const code = result.code ?? null;
  if (code === null) {
    // No explicit signal: prefer permanent (a post that cannot be proven
    // failed-for-retryable-reasons stays failed) over burning attempts on
    // unknown conditions.
    return false;
  }

  // Transient classes: service blips, quota/limit windows, form retries.
  //   1  — API Unknown
  //   2  — API Temporarily Unavailable
  //   4  — Application Request Limit Reached
  //   32 — Deprecated. (kept for older codes, unknown codes stay terminal)
  //   33 — Page request limit reached
  //   17 — User request limit reached
  //   506 — Duplicate post (Facebook already holds it; treat as permanent)
  if (code === 1 || code === 2 || code === 4 || code === 17 || code === 32 || code === 33) {
    return true;
  }

  // OAuth exceptions (most commonly expired tokens, e.g. code 190),
  // permission denials (10, 200, 231), invalid parameters (100) — none of
  // these heal on the next tick; retrying would spam the user with
  // identical failures until Facebook eventually revokes the token.
  return false;
}

export type PostStatus = "pending" | "publishing" | "published" | "failed";
export type LogStatus = "published" | "failed" | "skipped";

export interface LogInput {
  postId: string;
  status: LogStatus;
  responseMessage: string | null;
  published: boolean;
}

export interface PublishDeps {
  /** Due AND pending TEXT posts, oldest first (media excluded at the SQL level). */
  getDuePosts(now: Date, limit: number): Promise<DuePostRow[]>;
  /**
   * Due AND pending MEDIA rows that still lack their one 'skipped' log,
   * oldest first and bounded — the separate query that owns skip-logging
   * (Task 16, AUD-003).
   */
  getDueMediaPosts(now: Date, limit: number): Promise<DuePostRow[]>;
  /**
   * Atomic pending -> publishing, rechecking `scheduled_at <= now` in the
   * same statement (Task 16, AUD-005). Null means another instance claimed
   * it, or the user rescheduled it out of this tick.
   */
  claimPost(id: string, now: Date): Promise<DuePostRow | null>;
  getAccount(id: string): Promise<AccountRow | null>;
  /** Opens a sealed token; throws TokenCryptoError on any failure. */
  decrypt(encrypted: string): string;
  publishText(input: {
    pageId: string;
    message: string;
    accessToken: string;
  }): Promise<PublishGraphResult>;
  recordLog(input: LogInput): Promise<void>;
  setPostStatus(id: string, status: PostStatus): Promise<void>;
  getPublishingPostIds(): Promise<string[]>;
  /** How many terminal 'failed' rows a post already carries. */
  countFailedLogs(postId: string): Promise<number>;
  getLatestLogStatus(postId: string): Promise<string | null>;
  /**
   * Latest log's response_message (null when no rows exist) — the extra
   * signal the heal uses to distinguish a terminal failure from a known-
   * retry-able one (the response_message carries a `retrying:` prefix).
   * When unavailable or ambiguous, the heal stays honest: no status flip.
   */
  getLatestLogMessage(postId: string): Promise<string | null>;
  hasLogWithStatus(postId: string, status: LogStatus): Promise<boolean>;
}

export interface TickCounts {
  /** 'publishing' rows whose status was healed from their outcome log. */
  healed: number;
  due: number;
  claimed: number;
  published: number;
  failed: number;
  /** Due media posts left scheduled (logged once as 'skipped'). */
  skipped: number;
  /** Posts lost to another instance's claim — never published twice. */
  raced: number;
  /** Claims the database refused outright — no publish, batch continues. */
  claimErrors: number;
}

/**
 * Builds the official Graph `/{page-id}/feed` request.
 *
 * The access token travels in the POST body (form-encoded), never in the
 * URL — URLs end up in logs, history and referrers. The appsecret_proof is
 * the HMAC-SHA256 of the token with the app secret, as Meta requires.
 */
export function buildFeedRequest(input: {
  pageId: string;
  message: string;
  accessToken: string;
  appSecret: string;
}): { url: string; body: URLSearchParams } {
  const proof = createHmac("sha256", input.appSecret)
    .update(input.accessToken)
    .digest("hex");

  return {
    url: `https://graph.facebook.com/${GRAPH_VERSION}/${encodeURIComponent(input.pageId)}/feed`,
    body: new URLSearchParams({
      message: input.message,
      access_token: input.accessToken,
      appsecret_proof: proof,
    }),
  };
}

/**
 * Turns a Graph error object into a short, loggable sentence.
 *
 * Truncated so a hostile or verbose upstream response cannot flood
 * publish_logs; never includes anything we sent (token, proof, secret).
 */
export function summariseGraphError(
  error: unknown,
  fallback: string,
  maxLength = 300,
): string {
  if (error !== null && typeof error === "object" && !Array.isArray(error)) {
    const candidate = error as { message?: unknown; code?: unknown };
    const hasCode = typeof candidate.code === "number";
    const message =
      typeof candidate.message === "string" && candidate.message.trim()
        ? candidate.message.trim()
        : null;

    // An object that carries neither code nor message tells us nothing —
    // the caller's fallback sentence is the honest description on its own.
    if (!hasCode && message === null) {
      return fallback;
    }

    const code = hasCode ? ` (code ${candidate.code as number})` : "";
    const summary = `Facebook rejected the request${code}: ${message ?? fallback}`;
    return summary.length <= maxLength
      ? summary
      : `${summary.slice(0, maxLength - 1)}…`;
  }

  return fallback;
}

/**
 * Messages the tick itself constructs and therefore trust — everything
 * that's a secret can't make it in. A failure whose message is not in
 * this set is caught and redacted to a neutral sentence; the specialist
 * detail exists only in the server log.
 *
 * NOTE: nothing here holds user-supplied text. The one string from the
 * outside (Graph's error message) passes through summariseGraphError,
 * which caps its length and never carries a token/proof/secret.
 */
const SAFE_PUBLISH_REASONS: ReadonlySet<string> = new Set([
  "The post is not linked to a connected account.",
  "The connected account no longer exists.",
  "The linked account is not a Facebook Page.",
  "The connected account has no Facebook Page id.",
  "The connected account has no stored access token.",
  TOKEN_EXPIRED_MESSAGE,
  TOKEN_UNKNOWN_MESSAGE,
  "Token decryption failed (wrong key or tampered data).",
]);

function safeReason(err: unknown): string {
  const msg = err instanceof Error ? err.message : null;
  if (msg !== null && SAFE_PUBLISH_REASONS.has(msg)) return msg;
  return "Unexpected error while publishing.";
}

/**
 * Heal target for a row sitting in 'publishing' whose tick died mid-flight.
 * Distinguishes a terminal failure log from a known-retry-able one (`retrying:` prefix).
 * Returns null when healing cannot be done honestly.
 */
function healTarget(
  logStatus: string | null,
  logMessage: string | null,
  rowStatus: string,
): "published" | "pending" | "failed" | null {
  if (rowStatus !== "publishing") return null;
  if (logStatus === null) return null;
  if (logStatus === "published") return "published";
  if (logStatus === "failed") {
    return logMessage?.startsWith(RETRY_LOG_PREFIX) ? "pending" : "failed";
  }
  return null;
}

/**
 * Builds the retry signal prefix used inside `response_message`. Partner
 * to the ticks that mark a row retryable.
 */
export const RETRY_LOG_PREFIX = "retrying: ";

/**
 * One cron tick: heal, then claim-and-publish due posts in age order.
 *
 * Never throws for per-post problems — a bad post is recorded as failed
 * and the tick continues. It only throws if the database itself fails.
 */
export async function runPublishTick(
  deps: PublishDeps,
  options: { now?: Date; limit?: number } = {},
): Promise<TickCounts> {
  const now = options.now ?? new Date();
  const limit = options.limit ?? MAX_POSTS_PER_TICK;
  const counts: TickCounts = {
    healed: 0,
    due: 0,
    claimed: 0,
    published: 0,
    failed: 0,
    skipped: 0,
    raced: 0,
    claimErrors: 0,
  };

  // --- Heal: outcome written, status write was interrupted ----------------
  // A row sitting in 'publishing' without a terminal log decision — or
  // carrying a 'retrying:' log from the tick before it crashed — must be
  // put back on its tracks rather than misread as a terminal fail. The
  // latest log's response_message is what distinguishes those two cases.
  const publishingIds = await deps.getPublishingPostIds();

  for (const id of publishingIds) {
    const [latest, latestMessage] = await Promise.all([
      deps.getLatestLogStatus(id),
      deps.getLatestLogMessage(id),
    ]);

    const healed = healTarget(latest, latestMessage, "publishing");

    if (healed !== null) {
      // The log is the source of truth (written first, deliberately).
      await deps.setPostStatus(id, healed);
      counts.healed += 1;
    }
    // No terminal log: possibly another instance's live attempt — leave it.
  }

  // --- Media: skip-logged via their own bounded query (Task 16, AUD-003) ---
  // Media rows are excluded from getDuePosts AT THE SQL LEVEL, so they can
  // never consume a text slot. This phase only records the honest "left
  // scheduled" outcome — once per row — for as many rows as the bound
  // allows this tick (the query returns only rows still missing that log).
  const mediaDue = await deps.getDueMediaPosts(now, MEDIA_SKIP_SCAN_LIMIT);

  for (const post of mediaDue) {
    if (!(await deps.hasLogWithStatus(post.id, "skipped"))) {
      await deps.recordLog({
        postId: post.id,
        status: "skipped",
        responseMessage: MEDIA_SKIP_MESSAGE,
        published: false,
      });
    }
    counts.skipped += 1;
  }

  // --- Candidates: due AND pending (text only — media handled above) ------
  const due = await deps.getDuePosts(now, limit);
  counts.due = due.length;

  for (const post of due) {
    // --- Claim: the single gate before any publish -------------------------
    // AUD-005 (Task 16): `now` travels INTO the claim so its WHERE clause
    // rechecks scheduled_at atomically — a post the user rescheduled into
    // the future since this tick's due fetch is not claimed and never
    // publishes.
    //
    // Task 64: any failure of the claim itself (a bad row, DB pressure, a
    // permission error) must NOT abort the remaining posts; the count
    // tells the caller whether this happened. The post is left pending
    // (the claim wrote nothing) and can be retried next tick.
    let claimed: DuePostRow | null = null;
    try {
      claimed = await deps.claimPost(post.id, now);
    } catch {
      counts.claimErrors += 1;
      continue;
    }

    if (!claimed) {
      // Another instance owns it now — no Facebook call, no log, no status.
      counts.raced += 1;
      continue;
    }

    counts.claimed += 1;

    try {
      if (!claimed.social_account_id) {
        throw new Error("The post is not linked to a connected account.");
      }

      const account = await deps.getAccount(claimed.social_account_id);

      if (!account) {
        throw new Error("The connected account no longer exists.");
      }
      if (account.platform !== "facebook") {
        throw new Error("The linked account is not a Facebook Page.");
      }
      if (!account.platform_user_id) {
        throw new Error("The connected account has no Facebook Page id.");
      }
      if (!account.access_token) {
        throw new Error("The connected account has no stored access token.");
      }

      // Task 36: never call Facebook with an expired, unknown or unreadable
      // stored token. The shared failure path below records the reconnect
      // instructions - no secret material reaches the logs, and the Graph
      // call is never attempted. A missing expiry is NOT a silent grant:
      // the user must reconnect so the flow re-stamps an expiry.
      const expiryState = tokenExpiryState(account.token_expires_at, now);
      if (expiryState === "expired") {
        throw new Error(TOKEN_EXPIRED_MESSAGE);
      }
      if (expiryState === "unknown") {
        throw new Error(TOKEN_UNKNOWN_MESSAGE);
      }

      // Server-side only: the sealed payload becomes plaintext right here
      // and travels solely to the Graph API inside the request body.
      const accessToken = deps.decrypt(account.access_token);

      const result = await deps.publishText({
        pageId: account.platform_user_id,
        message: claimed.content,
        accessToken,
      });

      if (result.ok) {
        await deps.recordLog({
          postId: claimed.id,
          status: "published",
          responseMessage: `Published as ${result.postId}`,
          published: true,
        });
        await deps.setPostStatus(claimed.id, "published");
        counts.published += 1;
      } else {
        // A publish attempt that failed WITH a retryable signal stays
        // retryable, subject to the attempt budget. Anything else (or no
        // signal at all) is terminal — the user sees one honest outcome
        // rather than a silent retry storm.
        const previousFailures = await deps.countFailedLogs(post.id);
        const retryable = isRetryableFailure(result);

        if (retryable && previousFailures + 1 < MAX_PUBLISH_ATTEMPTS) {
          const note =
            result.code !== undefined && result.code !== null
              ? `${result.error} (attempt ${previousFailures + 1} of ${MAX_PUBLISH_ATTEMPTS}; will retry after the next tick).`
              : `${result.error} (attempt ${previousFailures + 1} of ${MAX_PUBLISH_ATTEMPTS}; will retry after the next tick).`;

          await deps.recordLog({
            postId: claimed.id,
            status: "failed",
            responseMessage: `retrying: ${note}`,
            published: false,
          });
          await deps.setPostStatus(claimed.id, "pending");
          counts.failed += 1;
        } else {
          const reason =
            result.code !== undefined && result.code !== null
              ? `${result.error} (retry budget exhausted after ${previousFailures + 1} attempts).`
              : result.error;

          await deps.recordLog({
            postId: claimed.id,
            status: "failed",
            responseMessage: reason,
            published: false,
          });
          await deps.setPostStatus(claimed.id, "failed");
          counts.failed += 1;
        }
      }
    } catch (error) {
      // Only our own literals pass through verbatim; a wrapped DB/pool
      // error surfaces as a neutral sentence with no credentials in it.
      const reason = safeReason(error);

      await deps.recordLog({
        postId: claimed.id,
        status: "failed",
        responseMessage: reason,
        published: false,
      });
      await deps.setPostStatus(claimed.id, "failed");
      counts.failed += 1;
    }
  }

  return counts;
}
