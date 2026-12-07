/**
 * GET /api/auth/instagram/callback — Instagram OAuth landing route.
 *
 * The dedicated Instagram flow started by GET /api/auth/instagram. It is a
 * separate flow from Facebook's with separate cookies and its own rate
 * limiter: no state, binding, cookie or bucket is ever shared.
 *
 *  1. per-client rate limit (cheapest check first);
 *  2. timing-safe validation of the one-time state cookie (CSRF);
 *  3. re-resolution of the caller's session and a binding check against
 *     the cookie the start route minted for this attempt (Task 25
 *     pattern): a flow can never save into another user's account (or an
 *     unauthenticated one), even with a captured callback URL;
 *  4. server-side exchange of the code for a short-lived token, then a
 *     best-effort upgrade to the long-lived token (on failure the
 *     short-lived token is saved and its ~1-hour expiry recorded
 *     honestly — the account still connects, with a stale-dated token);
 *  5. identity validation via the me endpoint (Authorization: Bearer -
 *     the token is never placed in a URL): /me?fields=user_id,username
 *     must yield a numeric user_id and a non-empty username;
 *  6. sealing the token with the existing AES-256-GCM vault and saving
 *     via saveSocialAccount with platform "instagram" — no plaintext
 *     token reaches the database, and the row can only ever land under
 *     the session owner verified in step 3.
 *
 *  No token, sealed payload, app secret or cookie value ever appears in
 *  a redirect, response body or log line. Instagram media publishing
 *  does not exist: connecting stores connection-only credentials, and
 *  the banner says so.
 *
 * The exact Instagram API with Instagram Login endpoints are the
 * well-known published defaults — see lib/social/instagramOAuth.ts for
 * the UNVERIFIED banner. Operator verification is required before this
 * flow is treated as live; until then it stays dark unless the
 * Instagram app is configured.
 */

import { NextRequest, NextResponse } from "next/server";

import { saveSocialAccount } from "@/lib/db";
import { encryptToken } from "@/lib/social/tokenCrypto";
import { buildInstagramCredentials } from "@/lib/social/instagramConfig";
import {
  INSTAGRAM_CALLBACK_PER_CLIENT_MINUTE_CAP,
  INSTAGRAM_LONG_LIVED_URL,
  INSTAGRAM_ME_URL,
  INSTAGRAM_STATE_COOKIE,
  INSTAGRAM_BINDING_COOKIE,
  INSTAGRAM_TOKEN_URL,
  SHORT_LIVED_FALLBACK_SECONDS,
  parseInstagramIdentity,
  parseLongLivedToken,
  parseShortLivedToken,
  persistInstagramAccount,
} from "@/lib/social/instagramOAuth";
import { rateLimitHeaders } from "@/lib/social/oauthStart";
import { oauthBindingMatches, oauthStatesMatch } from "@/lib/social/oauthState";
import { resolveUserId } from "@/lib/server/session";
import {
  createRateLimiter,
  getClientKey,
  loadGuardConfig,
} from "@/lib/server/requestGuard";

const SITE_URL = process.env.NEXT_PUBLIC_SITE_URL ?? "http://localhost:3000";

/** Shared across requests so the counters survive between calls. */
const guardConfig = loadGuardConfig(process.env);

/** Own limiter instance — never shared with the Facebook callback. */
const limiter = createRateLimiter({
  perClient: Math.min(
    guardConfig.perClientPerMinute,
    INSTAGRAM_CALLBACK_PER_CLIENT_MINUTE_CAP,
  ),
  global: guardConfig.globalPerMinute,
});

/** Sends the browser back to the app; state cookie cleared in ONE place. */
function redirectWithStatus(params: Record<string, string>): NextResponse {
  const url = new URL("/", SITE_URL);
  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, value);
  }
  return NextResponse.redirect(url.toString());
}

/**
 * Every response leaving this route passes through here exactly once —
 * the one-time state cookie can therefore never be left behind on any
 * exit path (Task 6 pattern, applied to the Instagram cookies). The
 * binding cookie is deliberately NOT cleared (re-minted on each start).
 */
function clearStateCookie(response: NextResponse): NextResponse {
  response.cookies.delete(INSTAGRAM_STATE_COOKIE);
  return response;
}

export async function GET(request: NextRequest) {
  const response = await handleCallback(request);
  return clearStateCookie(response);
}

async function handleCallback(request: NextRequest): Promise<NextResponse> {
  // Rate limit FIRST: cheaper than state validation, before token work.
  const decision = limiter.check(getClientKey(request.headers));

  if (!decision.allowed) {
    console.warn("[Supreme AI] Rate limit hit on /api/auth/instagram/callback.");
    return NextResponse.json(
      {
        success: false,
        message: "Too many login attempts. Please wait a moment and try again.",
      },
      { status: 429, headers: rateLimitHeaders(decision, Date.now()) },
    );
  }

  const { searchParams } = new URL(request.url);

  const errorEndpoint = new URL(request.url).searchParams.get("error");

  // OAuth consent-page denial: Meta redirects back here with ?error=...
  // rather than ?code=. That is not a protocol failure — it is the user
  // saying "no, thanks". Answer with an honest cancelled-outcome redirect
  // (same convention as FB's fb_error=auth-required/auth-mismatch) instead
  // of a JSON 400 the user's browser cannot render.
  if (errorEndpoint !== null) {
    return redirectWithStatus({
      instagram_error: "authorization-denied",
    });
  }

  const code = searchParams.get("code");
  const state = searchParams.get("state");
  const savedState = request.cookies.get(INSTAGRAM_STATE_COOKIE)?.value;

  if (
    !code ||
    !state ||
    !savedState ||
    !oauthStatesMatch(state, savedState)
  ) {
    return NextResponse.json(
      { success: false, message: "Invalid Instagram OAuth response" },
      { status: 400 },
    );
  }

  // --- Session + binding (the callback's owner) ------------------------
  const userId = await resolveUserId(request.headers);

  if (userId === null) {
    return redirectWithStatus({ instagram_error: "auth-required" });
  }

  const binding = request.cookies.get(INSTAGRAM_BINDING_COOKIE)?.value;

  if (!oauthBindingMatches(binding, userId)) {
    return redirectWithStatus({ instagram_error: "auth-mismatch" });
  }

  // --- Instagram credentials (Task 40) ----------------------------------
  const credentials = buildInstagramCredentials(process.env);
  if (!credentials.ok) {
    return NextResponse.json(
      { success: false, message: credentials.message },
      { status: 503 },
    );
  }
  const { appId, appSecret, redirectUri } = credentials.credentials;

  // --- 1. Short-lived token exchange (server-side only) ---------------
  // client_secret travels in the form body — never in a URL, never in
  // the response.
  let shortToken: { accessToken: string; userId: string } | null = null;
  let expiresInSeconds = SHORT_LIVED_FALLBACK_SECONDS;

  try {
    const tokenResponse = await fetch(INSTAGRAM_TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: appId,
        client_secret: appSecret,
        grant_type: "authorization_code",
        redirect_uri: redirectUri,
        code,
      }).toString(),
      cache: "no-store",
    });

    const body = await tokenResponse.json().catch(() => null);
    shortToken = tokenResponse.ok ? parseShortLivedToken(body) : null;
  } catch {
    shortToken = null;
  }

  if (!shortToken) {
    // Fixed flag only — never a provider message, never a code.
    return redirectWithStatus({ instagram_error: "token-failed" });
  }

  let userToken = shortToken.accessToken;

  // --- 2. Long-lived upgrade (best effort) ----------------------------
  try {
    const upgraded = await fetch(
      `${INSTAGRAM_LONG_LIVED_URL}?${new URLSearchParams({
        grant_type: "ig_exchange_token",
        client_secret: appSecret,
        access_token: userToken,
      }).toString()}`,
      { cache: "no-store" },
    );

    const body = await upgraded.json().catch(() => null);
    const parsed = upgraded.ok ? parseLongLivedToken(body) : null;

    if (parsed) {
      userToken = parsed.accessToken;
      expiresInSeconds = parsed.expiresInSeconds;
    }
    // On failure the short-lived token stays, with its ~1-hour expiry —
    // honest, never hidden: the account still connects but is stale-dated.
  } catch {
    // best effort — keep the short-lived token
  }

  // --- 3. Identity validation ------------------------------------------
  let identity: { userId: string; username: string } | null = null;

  try {
    const meResponse = await fetch(
      `${INSTAGRAM_ME_URL}?${new URLSearchParams({ fields: "user_id,username" }).toString()}`,
      {
        cache: "no-store",
        headers: { authorization: `Bearer ${userToken}` },
      },
    );

    const body = await meResponse.json().catch(() => null);
    identity = meResponse.ok ? parseInstagramIdentity(body) : null;
  } catch {
    identity = null;
  }

  if (!identity) {
    return redirectWithStatus({ instagram_error: "identity-failed" });
  }

  // --- 4. Seal and save (tested decision core) ---------------------------
  // The seal-then-save contract lives in lib/social/instagramOAuth.ts
  // with its own tests; this route only wires production crypto + db:
  // encryptToken seals server-side, the record is only ever written
  // under the session-verified userId, and any failure answers with
  // the same honest save-failed redirect — never a false success.
  const persist = await persistInstagramAccount({
    userId,
    identity,
    userToken,
    expiresInSeconds,
    seal: encryptToken,
    save: saveSocialAccount,
  });

  if (persist.kind !== "saved") {
    // Code-only line — no token material, no secret bytes, ever.
    console.error(
      `[Supreme AI] Instagram connect: persistence failed (${persist.kind})`,
    );
    return redirectWithStatus({ instagram_error: "save-failed" });
  }

  console.log(
    `[Supreme AI] Instagram connect: 1 account saved for ${userId}`,
  );

  return redirectWithStatus({ instagram: "connected" });
}
