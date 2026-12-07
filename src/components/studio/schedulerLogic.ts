/**
 * Pure logic for the Social Media Scheduler frontend.
 *
 * No network, DOM or React in here: the component wires these functions to
 * the real endpoints (/api/social-accounts, /api/scheduled-posts,
 * /api/publish-logs, /api/auth/facebook) and the tests exercise them
 * directly on Node's test runner.
 *
 * Two contracts live here on purpose:
 *   - request bodies match the server's validation exactly (field names,
 *     ISO-8601 times, future-only scheduling), so the form can never send
 *     a shape the API rejects for a structural reason;
 *   - every label and message states only what actually happened. Nothing
 *     here claims a post was published: status text comes from the
 *     database, and connection messages come from the OAuth callback's own
 *     result flags.
 */

/* --- Row types: exactly what the APIs return (minus token material) ----- */

export interface SocialAccount {
  id: string;
  platform: string;
  account_name: string | null;
  created_at?: string | null;
  // access_token / refresh_token are deliberately absent: the accounts
  // route withholds them and this UI never handles token material.
  // Staleness marker for the stored account (ISO), allowlisted by the
  // accounts route so the UI can flag an account that needs a fresh
  // connect. Not a credential; therefore allowed on the client.
  token_expires_at?: string | Date | null;
}

export interface ScheduledPost {
  id: string;
  content: string;
  media_url: string | null;
  scheduled_at: string;
  status: string;
  social_account_id: string | null;
}

export interface PublishLog {
  id: string;
  platform: string;
  status: string;
  response_message: string | null;
  published_at: string | null;
  created_at?: string | null;
}

/* --- Constants ---------------------------------------------------------- */

/** Composer guard; the server accepts more but the UI keeps posts sane. */
export const MAX_POST_LENGTH = 5000;

/**
 * Posts must be scheduled at least this far ahead. The server rejects any
 * time that is not in the future; the one-minute buffer keeps a "future"
 * pick from expiring before the user finishes clicking.
 */
export const MIN_LEAD_MS = 60_000;

/** Statuses the dashboard counts. Others still render via statusMeta. */
export const TRACKED_STATUSES = ["pending", "publishing", "published", "failed"] as const;

/* --- Date/time helpers -------------------------------------------------- */

const pad2 = (value: number) => String(value).padStart(2, "0");

/**
 * Formats a moment as an HTML `datetime-local` value in the viewer's own
 * timezone ("2026-11-03T11:30"). Invalid input yields "" so a broken row
 * never produces a garbage picker value.
 */
export function toDateTimeLocal(value: string | Date): string {
  const date = typeof value === "string" ? new Date(value) : value;
  if (Number.isNaN(date.getTime())) return "";

  return (
    `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}` +
    `T${pad2(date.getHours())}:${pad2(date.getMinutes())}`
  );
}

/**
 * Converts a `datetime-local` value into a UTC ISO string. The input is
 * wall-clock WITHOUT any timezone annotation (the HTML control formats to
 * exactly this shape), and must be parsed as the viewer's LOCAL time. We
 * do that explicitly rather than relying on `new Date(value)` because the
 * latter is implementation-defined for values that cross a DST boundary:
 *   - `"2026-03-08T02:30"` does not exist in America/New_York on the
 *     spring-forward transition; some engines silently normalize it to
 *     `03:00` and some throw;
 *   - the same `"2026-11-01T01:30"` (fall-back) is ambiguous.
 * Explicitly splitting the parts and constructing a Date in local time
 * guarantees the same conversion every user sees on every platform.
 *
 * Returns null for anything outside the expected `YYYY-MM-DDTHH:MM` shape —
 * a trailing offset or `Z` would promise information the control never
 * carries; refusing it beats inventing one.
 */
export function fromDateTimeLocal(value: string): string | null {
  if (!value) return null;

  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value);
  if (match === null) return null;

  const [, year, month, day, hours, minutes] = match;
  const date = new Date(
    Number(year),
    Number(month) - 1,
    Number(day),
    Number(hours),
    Number(minutes),
    0,
    0,
  );

  // A constructed Date that overflowed to another month means the input was
  // not a real calendar date (e.g. "2026-02-31T00:00"); reject it.
  if (
    date.getFullYear() !== Number(year) ||
    date.getMonth() !== Number(month) - 1 ||
    date.getDate() !== Number(day) ||
    date.getHours() !== Number(hours) ||
    date.getMinutes() !== Number(minutes)
  ) {
    return null;
  }

  return date.toISOString();
}

/**
 * The composer's starting slot: the next half-hour at least an hour from
 * `now`. Pre-filling it means a beginner can schedule with two clicks.
 */
export function defaultScheduleLocal(now: Date): string {
  const next = new Date(now.getTime() + 60 * 60 * 1000);
  const minutes = next.getMinutes();
  const rounded = minutes % 30 === 0 ? minutes : minutes + (30 - (minutes % 30));
  next.setMinutes(rounded, 0, 0);
  return toDateTimeLocal(next);
}

/* --- Validation & request bodies ---------------------------------------- */

export type BuildResult<T> = { ok: true; body: T } | { ok: false; error: string };

export interface ComposerInput {
  content: string;
  accountId: string;
  scheduledAtLocal: string;
}

export interface EditInput {
  content: string;
  scheduledAtLocal: string;
}

/** Body POST /api/scheduled-posts expects. */
export interface CreateBody {
  content: string;
  scheduled_at: string;
  social_account_id: string;
}

/** Body PATCH /api/scheduled-posts/[id] accepts from the edit form. */
export interface UpdateBody {
  content: string;
  scheduled_at: string;
}

/**
 * Shared schedule check. Messages are deliberately specific: "empty",
 * "unparseable", "in the past" and "too soon" are different mistakes with
 * different fixes, and the server mirrors the future-only rule.
 */
export function validateScheduleTime(scheduledAtLocal: string, now: Date): string | null {
  if (!scheduledAtLocal) return "Pick a date and time.";

  const target = new Date(scheduledAtLocal);
  if (Number.isNaN(target.getTime())) return "That date and time is not valid.";

  const lead = target.getTime() - now.getTime();
  if (lead <= 0) return "Scheduled time must be in the future.";
  if (lead < MIN_LEAD_MS) return "Schedule at least a minute from now.";

  return null;
}

export function validateComposer(input: ComposerInput, now: Date): string | null {
  if (!input.content.trim()) return "Write some content for your post.";
  if (!input.accountId) return "Choose an account to post to.";
  return validateScheduleTime(input.scheduledAtLocal, now);
}

export function buildCreateBody(input: ComposerInput, now: Date): BuildResult<CreateBody> {
  const error = validateComposer(input, now);
  if (error !== null) return { ok: false, error };

  const scheduledAt = fromDateTimeLocal(input.scheduledAtLocal);
  if (scheduledAt === null) return { ok: false, error: "That date and time is not valid." };

  return {
    ok: true,
    body: {
      content: input.content.trim(),
      scheduled_at: scheduledAt,
      social_account_id: input.accountId,
    },
  };
}

export function buildUpdateBody(input: EditInput, now: Date): BuildResult<UpdateBody> {
  if (!input.content.trim()) return { ok: false, error: "Write some content for your post." };

  const error = validateScheduleTime(input.scheduledAtLocal, now);
  if (error !== null) return { ok: false, error };

  const scheduledAt = fromDateTimeLocal(input.scheduledAtLocal);
  if (scheduledAt === null) return { ok: false, error: "That date and time is not valid." };

  return {
    ok: true,
    body: { content: input.content.trim(), scheduled_at: scheduledAt },
  };
}

/* --- Display helpers ---------------------------------------------------- */

export interface StatusMeta {
  label: string;
  className: string;
}

/**
 * Badge copy and colours per status. `published` keeps the brand accent in
 * its border and tint because the server only writes it after Facebook
 * confirmed a post id; the label itself is ink, not accent - a 10px accent
 * label on the 10% tint measures 4.41:1 and fails WCAG AA, while ink
 * clears it in both themes (the same reason the studio's Live badge is
 * ink). Unknown statuses fall back to their raw value rather than a
 * guessed label.
 */
const STATUS_META: Record<string, StatusMeta> = {
  pending: { label: "Pending", className: "border-line bg-elevated text-muted" },
  publishing: {
    label: "Publishing",
    className: "border-amber-500/40 bg-amber-500/10 text-amber-400",
  },
  published: {
    label: "Published",
    className: "border-accent/40 bg-accent/10 text-ink",
  },
  failed: { label: "Failed", className: "border-red-500/40 bg-red-500/10 text-red-400" },
  skipped: { label: "Skipped", className: "border-line bg-elevated text-muted" },
};

export function statusMeta(status: string): StatusMeta {
  return (
    STATUS_META[status] ?? { label: status, className: "border-line bg-elevated text-muted" }
  );
}

const PLATFORM_LABELS: Record<string, string> = {
  facebook: "Facebook",
  instagram: "Instagram",
  youtube: "YouTube",
};

export function platformLabel(platform: string): string {
  const known = PLATFORM_LABELS[platform];
  if (known) return known;
  if (!platform) return "Unknown platform";
  return platform.charAt(0).toUpperCase() + platform.slice(1);
}

export function accountLabel(account: SocialAccount): string {
  const name = account.account_name?.trim();
  return name ? name : `${platformLabel(account.platform)} account`;
}

/**
 * Staleness marker for the connected-accounts surface (Task 36).
 * Mirrors the server-side rule: a present staleness marker in the past,
 * or a missing one, flags the row as needing a fresh connect.
 */
export function isAccountTokenStale(
  account: SocialAccount,
  now: Date = new Date(),
): boolean {
  const raw = account.token_expires_at;
  if (raw === null || raw === undefined) return true;
  if (raw instanceof Date) return raw.getTime() <= now.getTime();
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) || parsed.getTime() <= now.getTime();
}

/**
 * Accounts the composer may target: Facebook only, because Facebook is
 * the one publishing platform wired end to end. Instagram rows (saved by
 * the connect flow's discovery) still appear in the connected-accounts
 * list — they are real rows — but can never be picked for scheduling;
 * the server enforces the same rule, so this filter is courtesy, not the
 * security boundary.
 */
export function selectableAccounts(accounts: readonly SocialAccount[]): SocialAccount[] {
  return accounts.filter((account) => account.platform === "facebook");
}

/**
 * How a post's target account is described in the list. All three outcomes
 * are honest: linked-and-found shows the name, linked-but-gone says so, and
 * unlinked says so (the API allows posts with no account).
 */
export function describePostAccount(
  post: ScheduledPost,
  accounts: readonly SocialAccount[],
): string {
  if (!post.social_account_id) return "No account linked";
  const account = accounts.find((candidate) => candidate.id === post.social_account_id);
  return account ? accountLabel(account) : "Unknown account";
}

/** Human timestamp for rows; a corrupt value never renders as "Invalid Date". */
export function formatSchedule(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "Unknown date";

  return date.toLocaleString(undefined, {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

export type StatusCounts = Record<(typeof TRACKED_STATUSES)[number], number>;

/** Dashboard counters; statuses outside the tracked set are ignored. */
export function summariseStatuses(posts: readonly ScheduledPost[]): StatusCounts {
  const counts: StatusCounts = { pending: 0, publishing: 0, published: 0, failed: 0 };

  for (const post of posts) {
    if ((TRACKED_STATUSES as readonly string[]).includes(post.status)) {
      counts[post.status as keyof StatusCounts] += 1;
    }
  }

  return counts;
}

/* --- OAuth return messages ---------------------------------------------- */

export interface ConnectBanner {
  kind: "success" | "error";
  message: string;
}

/**
 * Maps the callback's redirect flags (?fb= / ?fb_error= / ?ig= / ?pg=) to one
 * banner. The callback is the only source of truth here - this function
 * invents no outcomes, and an unrecognised code falls back to a generic,
 * honest line. The Instagram suffix (?ig=connected|none|error) only ever
 * rides on a successful Facebook connect and states exactly what the
 * discovery phase reported - never a publish, because none exists yet.
 * ?pg=partial rides the same success and states that the Page listing
 * stopped early, so the saved count is not a complete inventory.
 */
export function describeConnectResult(params: URLSearchParams): ConnectBanner | null {
  // Dedicated Instagram connect flow (Task 41): its own return path and
  // its own flags, checked before the Facebook flags. These can never
  // collide with the Facebook flow's (?fb= / ?ig= / ?pg=) — a dedicated
  // connect never sets an fb flag, and a Facebook connect never sets
  // an "instagram"/"instagram_error" flag.
  if (params.get("instagram") === "connected") {
    return {
      kind: "success",
      message:
        "Instagram connected - 1 account saved (connection only -" +
        " Instagram posting is not available yet).",
    };
  }
  const instagramError = params.get("instagram_error");
  if (instagramError !== null) {
    const messages: Record<string, string> = {
      "auth-required":
        "Instagram sign-in needs a Supreme AI session first. Please sign in, then connect Instagram again.",
      "auth-mismatch":
        "This Instagram request no longer matches your current sign-in, so nothing was connected. Please try connecting Instagram again.",
      "token-failed":
        "Instagram sign-in could not complete - Instagram rejected the authorization exchange. Please try again.",
      "identity-failed":
        "Instagram sign-in succeeded, but the account details could not be read. Please try connecting again.",
      "save-failed":
        "Instagram connection worked, but the account could not be saved. Please try again.",
      "authorization-denied":
        "You cancelled the Instagram connection. Nothing was connected. You can try again whenever you're ready.",
    };

    return {
      kind: "error",
      message:
        messages[instagramError] ??
        "Instagram connection did not complete. Please try again.",
    };
  }

  if (params.get("fb") === "connected") {
    const parsed = Number.parseInt(params.get("n") ?? "", 10);
    const pages = Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
    const base =
      pages === 1
        ? "Facebook connected - 1 Page saved."
        : `Facebook connected - ${pages} Pages saved.`;

    // Task 30R (D1): the callback flags a listing that stopped early
    // (?pg=partial). The saved count is then NOT a complete inventory of
    // the account's Pages, and saying so is mandatory — silence here
    // would claim a completeness the discovery did not achieve. The
    // Instagram suffix below still composes on top of this text.
    const withPartial =
      params.get("pg") === "partial"
        ? `${base} Facebook stopped listing Pages early, so some Pages may be missing` +
          " - connect Facebook again to retry."
        : base;

    return describeInstagramOutcome(params.get("ig"), withPartial);
  }

  const code = params.get("fb_error");
  if (code === null) return null;

  const messages: Record<string, string> = {
    // Session-bound refusals: the callback stops before any database write,
    // so both messages state plainly that nothing was connected and what to
    // do next. "mismatch" never says whose session it was - that detail is
    // not the reader's to know.
    "auth-required":
      "Facebook sign-in needs a Supreme AI session first. Please sign in, then connect Facebook again.",
    "auth-mismatch":
      "This Facebook request no longer matches your current sign-in, so nothing was connected. Please try connecting Facebook again.",
    "pages-unavailable":
      "Facebook login worked, but your Pages could not be listed. Make sure the account manages a Page, then connect again.",
    "no-pages":
      "No Facebook Page was found on that account. Create or choose a Page on Facebook, then connect again.",
    "save-failed":
      "Facebook login worked, but the account could not be saved. Please try again.",
  };

  return {
    kind: "error",
    message: messages[code] ?? "Facebook connection did not complete. Please try again.",
  };
}

/**
 * The Instagram half of the connect banner. Every branch states only the
 * callback's own flag: "connected" says a row was saved (connection only —
 * no posting), "none" explains the professional-account requirement, and
 * "error" keeps the Facebook success visible while flagging the failure.
 * An absent or unknown flag adds nothing.
 */
function describeInstagramOutcome(ig: string | null, base: string): ConnectBanner {
  switch (ig) {
    case "connected":
      return {
        kind: "success",
        message:
          `${base} A linked Instagram professional account was also saved` +
          " (connection only - Instagram posting is not available yet).",
      };
    case "none":
      return {
        kind: "success",
        message:
          `${base} No linked Instagram professional account was found - only Business` +
          " or Creator accounts connected to a Facebook Page can be linked.",
      };
    case "error":
      return {
        kind: "error",
        message:
          `${base} Instagram discovery failed - your Facebook Pages are saved,` +
          " but connecting again is needed to retry Instagram.",
      };
    default:
      return { kind: "success", message: base };
  }
}

/* --- Delete failures ----------------------------------------------------- */

/**
 * The API answers every delete failure with the same generic line. When it
 * is the database's foreign-key refusal (a post that already has publish
 * logs cannot be removed), say why in beginner terms instead of leaving a
 * bare "Failed to delete post".
 */
export function describeDeleteFailure(message: string): string {
  if (message === "Failed to delete post") {
    return "Failed to delete post - a post that already has publishing logs is kept so its history is not lost.";
  }
  return message;
}
