/**
 * Dedicated Instagram Login OAuth — pure core (Task 41).
 *
 * WHAT THIS IS
 *   The Instagram equivalent of lib/social/oauthStart.ts + the pure pieces
 *   of the Facebook callback, adapted to the dedicated Instagram Meta App
 *   configured independently in Task 40 (INSTAGRAM_APP_ID /
 *   INSTAGRAM_APP_SECRET / INSTAGRAM_REDIRECT_URI). Everything here is
 *   pure and injected so the exact redirect behaviour is unit-testable;
 *   the routes are thin wires over requestGuard -> these functions ->
 *   response.
 *
 * ENDPOINTS AND SCOPES — READ THIS FIRST (unverified by necessity)
 *   This build has no Instagram Meta App and no network access to Meta,
 *   so the exact authorization/token/me endpoints and the scope below are
 *   the well-known defaults of the **Instagram API with Instagram
 *   Login** product (as published when that product superseded the older
 *   Facebook-piggyback "Instagram Graph API" flow this codebase still has
 *   for discovery). They are pinned ONCE, here, so Task 45+ can correct
 *   them honestly in a single place after the operator stands the app
 *   up — nothing in this file has been exercised against Meta, and no
 *   Instagram sign-in claim may be made until live verification is done.
 *
 *   - Authorization:  GET  https://www.instagram.com/oauth/authorize
 *     Parameters: client_id, redirect_uri, response_type=code, scope, state
 *   - Code -> short token: POST form-urlencoded
 *             https://api.instagram.com/oauth/access_token
 *     (client_id + client_secret + grant_type=authorization_code +
 *      redirect_uri + code)
 *   - Short -> long token: GET https://graph.instagram.com/access_token?
 *             grant_type=ig_exchange_token&client_secret=...&access_token=...
 *   - Identity: GET https://graph.instagram.com/me?fields=user_id,username
 *     (Authorization: Bearer <token> — the token never rides a URL)
 *   - Scope: instagram_business_basic — the base permission of the
 *     Instagram API with Instagram Login; NO publishing scope is
 *     requested in this phase.
 *
 * INSTAGRAM CREDENTIALS ARE NEVER FACEBOOK CREDENTIALS (Task 40).
 *   This module takes the already-validated InstagramCredentials object;
 *   it has no access to process.env at all. Missing/incomplete
 *   configuration is handled by the caller reporting the honest
 *   not-configured state before anything here runs. There is no
 *   fallback to FACEBOOK_* anywhere below.
 *
 * SERVER-SIDE ONLY. No SNS secret, token or sealed payload is ever
 *   exposed to the browser: the only values that leave this server in
 *   a redirect are the `state` nonce (one-time, httpOnly cookie-bound)
 *   and the `ig`/`ig_error` status flags consumed by
 *   describeConnectResult on "/".
 */

import { randomBytes } from "node:crypto";

import { buildInstagramCredentials } from "./instagramConfig.ts";
import { rateLimitHeaders, type OAuthRateDecision } from "./oauthStart.ts";

/** The authorization window (unverified default — see module header). */
export const INSTAGRAM_AUTHORIZE_URL = "https://www.instagram.com/oauth/authorize";
export const INSTAGRAM_TOKEN_URL = "https://api.instagram.com/oauth/access_token";
export const INSTAGRAM_LONG_LIVED_URL = "https://graph.instagram.com/access_token";
export const INSTAGRAM_ME_URL = "https://graph.instagram.com/me";

/** Instance-specific OAuth service base for exchanging and upgrading tokens (kept a constant so it is corrected in one place). */
export const INSTAGRAM_SCOPE = "instagram_business_basic";

/** Cookie holding the one-time state nonce. */
export const INSTAGRAM_STATE_COOKIE = "instagram_oauth_state";
/** Cookie holding the user id this attempt belongs to (CSRF owner binding). */
export const INSTAGRAM_BINDING_COOKIE = "instagram_oauth_binding";

/** Same cap as Facebook's callback — twenty attempts per minute. */
export const INSTAGRAM_CALLBACK_PER_CLIENT_MINUTE_CAP = 20;
export const INSTAGRAM_START_PER_CLIENT_MINUTE_CAP = 10;

/** Short-lived tokens last ~1 hour; used only when the exchange omits expires_in. */
export const SHORT_LIVED_FALLBACK_SECONDS = 60 * 60;
/** Long-lived tokens last ~60 days; used only when ig_exchange_token omits expires_in. */
export const LONG_LIVED_FALLBACK_SECONDS = 60 * 24 * 60 * 60;

/** Mint the one-time state nonce: 32 random bytes as lowercase hex. */
export function defaultNewState(): string {
  return randomBytes(32).toString("hex");
}

export interface BuildAuthorizationInput {
  clientId: string;
  redirectUri: string;
  state: string;
  scope?: string;
}

/**
 * Builds the authorization URL. Only the caller-validated three values go
 * in — nothing client-supplied ever influences this string.
 */
export function buildAuthorizationLocation(input: BuildAuthorizationInput): string {
  const params = new URLSearchParams({
    client_id: input.clientId,
    redirect_uri: input.redirectUri,
    response_type: "code",
    scope: input.scope ?? INSTAGRAM_SCOPE,
    state: input.state,
  });

  return `${INSTAGRAM_AUTHORIZE_URL}?${params.toString()}`;
}

/** Parses { access_token, user_id } from the token exchange. */
export function parseShortLivedToken(
  data: unknown,
): { accessToken: string; userId: string } | null {
  if (!isRecord(data)) return null;

  const accessToken = data.access_token;
  const userId = data.user_id;

  if (typeof accessToken !== "string" || accessToken.length < 10) return null;
  if (typeof userId !== "string" && typeof userId !== "number") return null;

  const normalizedUserId = String(userId);
  if (!/^[0-9]+$/.test(normalizedUserId)) return null;

  return { accessToken, userId: normalizedUserId };
}

/** Parses { access_token, token_type, expires_in } from the ig_exchange_token upgrade. */
export function parseLongLivedToken(
  data: unknown,
): { accessToken: string; expiresInSeconds: number } | null {
  if (!isRecord(data)) return null;

  const accessToken = data.access_token;
  if (typeof accessToken !== "string" || accessToken.length < 10) return null;

  const expiresIn = typeof data.expires_in === "number" && Number.isFinite(data.expires_in)
    ? Math.max(1, Math.floor(data.expires_in))
    : LONG_LIVED_FALLBACK_SECONDS;

  return { accessToken, expiresInSeconds: expiresIn };
}

/** Parses { user_id, username } from the me endpoint. */
export function parseInstagramIdentity(
  data: unknown,
): { userId: string; username: string } | null {
  if (!isRecord(data)) return null;

  const userId = data.user_id;
  const username = data.username;

  const normalizedUserId =
    typeof userId === "number" && Number.isFinite(userId)
      ? String(userId)
      : typeof userId === "string"
        ? userId
        : null;

  if (normalizedUserId === null || !/^[0-9]+$/.test(normalizedUserId)) return null;

  if (
    typeof username !== "string" ||
    username.length === 0 ||
    username.length > 128 ||
    // printable non-control characters only
    !/^[^\x00-\x1f\x7f]+$/.test(username)
  ) {
    return null;
  }

  return { userId: normalizedUserId, username };
}

/** Identity granted by the callback's me-fetch (validated + normalized). */
export interface PersistInstagramIdentity {
  userId: string;
  username: string;
}

/** Record the db helper is asked to persist, sealed-token only. */
export interface PersistInstagramRecord {
  userId: string;
  platform: "instagram";
  platformUserId: string;
  accountName: string;
  encryptedToken: string;
  tokenExpiresAt: string;
}

/**
 * What the persistence attempt concluded. Never carries token material,
 * never partial rows: a saved row is only ever reported "saved" after
 * the save itself succeeded.
 */
export type PersistOutcome =
  | { kind: "saved" }
  | { kind: "seal-failed" }
  | { kind: "save-failed" };

/**
 * The seal-then-save step of an Instagram connect, as a pure injected
 * pipeline so the security contract is unit-tested directly:
 *
 *   1. `now` starts the clock; the expiry stamp is derived from the
 *      token's documented lifetime (the callback passes the upgraded or
 *      short-lived fallback horizon the server observed).
 *   2. The plaintext token is handed to `seal` — the ONLY place it ever
 *      appears in this flow — and sealed bytes are what the record carries.
 *   3. `save` is called with the sealed record OWNED by the session
 *      user id only; a seal failure aborts before `save` is reached,
 *      and a save failure is reported as "save-failed" — never
 *      "saved" — so the caller can surface an honest error.
 *
 * Never logs, never throws: every failure folds into an outcome.
 */
export async function persistInstagramAccount(input: {
  userId: string;
  identity: PersistInstagramIdentity;
  userToken: string;
  expiresInSeconds: number;
  now?: () => number;
  seal: (plaintext: string) => string;
  save: (record: PersistInstagramRecord) => Promise<unknown>;
}): Promise<PersistOutcome> {
  if (typeof input.userId !== "string" || input.userId.length === 0) {
    return { kind: "save-failed" };
  }
  if (typeof input.identity.userId !== "string" || input.identity.userId.length === 0) {
    return { kind: "save-failed" };
  }
  if (typeof input.userToken !== "string" || input.userToken.length === 0) {
    return { kind: "save-failed" };
  }

  const now = (input.now ?? Date.now)();
  const expiresAt = new Date(now + input.expiresInSeconds * 1000).toISOString();

  let sealed: string;
  try {
    sealed = input.seal(input.userToken);
  } catch {
    return { kind: "seal-failed" };
  }

  try {
    await input.save({
      userId: input.userId,
      platform: "instagram",
      platformUserId: input.identity.userId,
      accountName: input.identity.username,
      encryptedToken: sealed,
      tokenExpiresAt: expiresAt,
    });
  } catch {
    return { kind: "save-failed" };
  }

  return { kind: "saved" };
}

export interface InstagramStartInput {
  /** From requestGuard.evaluateOrigin. */
  originAllowed: boolean;
  /** Runs the route's dedicated limiter. Called only after the origin passed. */
  checkRate: () => OAuthRateDecision;
  /** Drives the cookie's Secure flag (NODE_ENV === "production"). */
  isProduction: boolean;
  /** Server-resolved session id, or null — resolveUserId output only. */
  userId: string | null;
  /** Server env; Instagram credentials come from buildInstagramCredentials. */
  env: Record<string, string | undefined>;
  /** Injectable for deterministic tests; defaults to 32 random bytes, hex. */
  newState?: () => string;
  /** Injectable clock for deterministic Retry-After math; defaults to Date.now. */
  now?: () => number;
}

export type InstagramStartOutcome =
  | { kind: "origin-blocked" }
  | { kind: "rate-limited"; rate: OAuthRateDecision; headers: Record<string, string> }
  | { kind: "unauthenticated" }
  | { kind: "not-configured"; message: string }
  | {
      kind: "redirect";
      location: string;
      state: string;
      /** The session user id this attempt belongs to — stored by the route. */
      binding: string;
      cookie: {
        httpOnly: boolean;
        secure: boolean;
        sameSite: "lax";
        path: "/";
        maxAge: number;
      };
    };

/**
 * Decides how GET /api/auth/instagram answers one request, in the same
 * order as the Facebook OAuth start: origin -> rate limit -> session ->
 * credentials -> redirect. Nothing here touches Next.js or the database;
 * nothing client-supplied is ever copied into the redirect. Public
 * because the start route's wiring must be thin and the decision unit
 * tested directly.
 */
export function resolveInstagramStart(
  input: InstagramStartInput,
): InstagramStartOutcome {
  if (!input.originAllowed) return { kind: "origin-blocked" };

  const rate = input.checkRate();
  if (!rate.allowed) {
    const nowMs = (input.now ?? Date.now)();
    return { kind: "rate-limited", rate, headers: rateLimitHeaders(rate, nowMs) };
  }

  if (input.userId === null) return { kind: "unauthenticated" };

  // Instagram credentials come from Task 40's independent builder — the
  // Facebook pair is never consulted. An incomplete configuration is an
  // honest "not configured" result, not a shared failure mode.
  const credentials = buildInstagramCredentials(input.env);
  if (!credentials.ok) {
    return { kind: "not-configured", message: credentials.message };
  }

  const state = (input.newState ?? defaultNewState)();
  const { credentials: cfg } = credentials;

  return {
    kind: "redirect",
    location: buildAuthorizationLocation({
      clientId: cfg.appId,
      redirectUri: cfg.redirectUri,
      state,
      scope: INSTAGRAM_SCOPE,
    }),
    state,
    binding: input.userId,
    cookie: {
      httpOnly: true,
      secure: input.isProduction,
      sameSite: "lax",
      path: "/",
      maxAge: 600,
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
