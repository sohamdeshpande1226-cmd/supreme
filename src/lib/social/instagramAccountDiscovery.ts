/**
 * Dedicated Instagram Professional account discovery (Task 42) — runs off
 * the connection saved by the DEDICATED Instagram OAuth flow (Task 41),
 * not the Facebook piggyback.
 *
 * WHAT THIS DOES
 *   Reads the stored Instagram account for the authenticated user, decrypts
 *   the stored token server-side, and asks the Instagram API with
 *   Instagram Login for this account's identity: `user_id, username,
 *   account_type`. It reports exactly what the answer supports:
 *
 *   - BUSINESS / CREATOR -> eligible (professional account);
 *   - PERSONAL           -> not professional (explicit answer, not a guess);
 *   - any other / absent / unrecognised value -> NOT professional (no
 *     silent classification of unknowns).
 *
 * UNVERIFIED ENDPOINT — SEE Task 41
 *   The base URL is the same well-known default pinned in
 *   instagramOAuth.ts (`https://graph.instagram.com`), which was never
 *   verified against Meta (this build has no Instagram app and no network
 *   access). The fields pinned below are the long-standing publication
 *   for the Instagram API with Instagram Login:
 *
 *     me?fields=user_id,username,account_type
 *
 *   account_type is documented as BUSINESS | CREATOR | PERSONAL. If the
 *   operator's configured product answers with different field values or
 *   names, only this file (fields + mapping) needs correcting; every
 *   failure mode above already fails closed with a specific status.
 *
 * SECURITY CONTRACT
 *   - The caller owns one row, scoped by user_id: the session id is the
 *     ONLY scope key; it never comes from a query, header or body.
 *   - Expired stamped tokens are never sent to Meta — `token_expires_at`
 *     in the past is a short-circuit "expired" outcome.
 *   - The token travels in the Authorization header, never in a URL;
 *     responses carrying OAuth errors are handled with code-only logging.
 *   - Nothing here classifies an account as professional without an
 *     explicit BUSINESS/CREATOR value, and nothing deletes or exports
 *     tokens. Facebook credentials are never read or reused.
 */

export const INSTAGRAM_GRAPH_BASE = "https://graph.instagram.com";
export const INSTAGRAM_ME_URL = `${INSTAGRAM_GRAPH_BASE}/me`;

/** The exact fields requested for identity + eligibility. Pinned once. */
export const INSTAGRAM_ACCOUNT_FIELDS = "user_id,username,account_type";

const ID_PATTERN = /^\d{1,32}$/;
const USERNAME_PATTERN = /^[A-Za-z0-9._]{1,30}$/;

/** Account types the Instagram API with Instagram Login is documented to return. */
export type AccountType = "BUSINESS" | "CREATOR" | "PERSONAL";

export interface DiscoveredAccount {
  userId: string;
  username: string;
  accountType: AccountType;
  professional: boolean;
}

export type FetchLike = (
  url: string,
  init?: RequestInit,
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export type DiscoveryOutcome =
  | { kind: "discovered"; account: DiscoveredAccount }
  | { kind: "network-error" }
  | { kind: "token-rejected" } // 401/403 or Graph code 190 — expired or invalid token
  | { kind: "failed"; status: number; graphCode: number | null } // permission / other failure
  | { kind: "invalid-response" }; // 200 but no usable account_type/username/user_id

/**
 * Validates the identity payload. Returns null for anything that is not
 * strictly the documented shape — callers map that to invalid-response.
 * account_type is preserved verbatim when one of BUSINESS/CREATOR/PERSONAL;
 * anything else returns null (unknown types must not be guessed into
 * professional accounts).
 */
export function parseAccountPayload(data: unknown): DiscoveredAccount | null {
  if (!isRecord(data)) return null;

  const userId = normalizeId(data.user_id);
  const username = normalizeUsername(data.username);
  const accountType = parseAccountType(data.account_type);

  if (userId === null || username === null || accountType === null) return null;

  return {
    userId,
    username,
    accountType,
    professional: accountType !== "PERSONAL",
  };
}

export function parseAccountType(value: unknown): AccountType | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toUpperCase();

  switch (normalized) {
    case "BUSINESS":
      return "BUSINESS";
    case "CREATOR":
      return "CREATOR";
    case "PERSONAL":
      return "PERSONAL";
    default:
      return null; // unknown type — never guessed into professional
  }
}

/** Graph error code 190 is the documented OAuthException. */
function graphErrorCode(data: unknown): number | null {
  if (!isRecord(data)) return null;
  const error = data.error;
  if (!isRecord(error)) return null;
  const code = (error as { code?: unknown }).code;
  return typeof code === "number" ? code : null;
}

/**
 * Asks Instagram for the account's identity + account type.
 * Never throws: every failure folds into an outcome the caller can map
 * to an honest message.
 */
export async function discoverInstagramAccount(input: {
  accessToken: string;
  fetchImpl?: FetchLike;
  graphBase?: string;
}): Promise<DiscoveryOutcome> {
  const fetchImpl: FetchLike = input.fetchImpl ?? fetch;
  const graphBase = input.graphBase ?? INSTAGRAM_GRAPH_BASE;

  const url = new URL(`${graphBase}/me`);
  url.search = new URLSearchParams({ fields: INSTAGRAM_ACCOUNT_FIELDS }).toString();

  let response: { ok: boolean; status: number; json(): Promise<unknown> };
  let payload: unknown;

  try {
    response = await fetchImpl(url.toString(), {
      cache: "no-store",
      // Task 31R posture: the token rides Authorization — never the URL.
      headers: { Authorization: `Bearer ${input.accessToken}` },
    });
    payload = await response.json().catch(() => null);
  } catch {
    return { kind: "network-error" };
  }

  if (!response.ok) {
    const code = graphErrorCode(payload);
    if (
      response.status === 401 ||
      response.status === 403 ||
      code === 190
    ) {
      return { kind: "token-rejected" };
    }
    return { kind: "failed", status: response.status, graphCode: code };
  }

  // Graph can answer 200 with an error envelope — treat it as failure.
  if (isRecord(payload) && payload.error !== undefined) {
    return { kind: "failed", status: response.status, graphCode: graphErrorCode(payload) };
  }

  const account = parseAccountPayload(payload);
  if (account === null) return { kind: "invalid-response" };

  return { kind: "discovered", account };
}

/* --- the session-bound decision core -------------------------------------- */

export interface ConnectedAccountRow {
  id: string;
  platform_user_id: string | null;
  access_token: string | null;
  token_expires_at: string | Date | null;
}

export type DiscoverySessionOutcome =
  | { kind: "not-connected" }
  | { kind: "expired" }
  | { kind: "unreadable-token" }
  | { kind: "network-error" }
  | { kind: "token-rejected" }
  | { kind: "failed" }
  | { kind: "invalid-response" }
  | { kind: "eligible"; account: DiscoveredAccount }
  | { kind: "personal" };

/**
 * The whole discovery flow as a pure, injected decision: session → row →
 * expiry short-circuit → decrypt → API → classification. Tests drive
 * every branch with fakes; the route wires only production dependencies.
 */
export async function runInstagramDiscovery(input: {
  userId: string | null;
  getConnectedAccount: () => Promise<ConnectedAccountRow | null>;
  decrypt: (sealed: string) => string;
  fetchImpl?: FetchLike;
  graphBase?: string;
  now?: Date;
}): Promise<DiscoverySessionOutcome> {
  if (input.userId === null) {
    // Not reachable from the route (it 401s first) — kept for the tests.
    throw new TypeError("runInstagramDiscovery requires a resolved user id");
  }

  const row = await input.getConnectedAccount();
  if (row === null) return { kind: "not-connected" };

  const now = input.now ?? new Date();
  const expiry = parseExpiry(row.token_expires_at);

  // An expiry that already passed is definitive — do not touch Meta.
  if (expiry !== null && expiry.getTime() <= now.getTime()) {
    return { kind: "expired" };
  }

  if (!row.access_token) return { kind: "unreadable-token" };

  let accessToken: string;
  try {
    accessToken = input.decrypt(row.access_token);
  } catch {
    // TokenCryptoError or anything else: log nothing sensitive, fail closed.
    return { kind: "unreadable-token" };
  }

  const outcome = await discoverInstagramAccount({
    accessToken,
    fetchImpl: input.fetchImpl,
    graphBase: input.graphBase,
  });

  switch (outcome.kind) {
    case "discovered":
      return outcome.account.professional
        ? { kind: "eligible", account: outcome.account }
        : { kind: "personal" };
    default:
      return outcome;
  }
}

function parseExpiry(raw: string | Date | null): Date | null {
  if (raw === null || raw === undefined) return null;
  if (raw instanceof Date) return Number.isNaN(raw.getTime()) ? null : raw;
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeId(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "string" && ID_PATTERN.test(value)) return value;
  return null;
}

function normalizeUsername(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return USERNAME_PATTERN.test(trimmed) ? trimmed : null;
}
