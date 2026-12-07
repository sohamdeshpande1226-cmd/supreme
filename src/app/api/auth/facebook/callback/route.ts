/**
 * GET /api/auth/facebook/callback — Facebook OAuth landing route.
 *
 * Completes the flow started by /api/auth/facebook:
 *  1. validates the state cookie (CSRF protection, unchanged);
 *  2. verifies the caller's Better Auth session and the
 *     facebook_oauth_binding cookie the start route minted for this
 *     attempt (Task 25): the session's own user id — resolved
 *     server-side, never read from a query, header or body — must match
 *     the binding before any code is exchanged or any account saved,
 *     otherwise the flow stops with ?fb_error=auth-required (no
 *     session) or ?fb_error=auth-mismatch (binding belongs to another
 *     account, or is missing);
 *  3. exchanges the code for a short-lived user token (unchanged);
 *  4. upgrades it to a long-lived token (best effort — the scheduler needs a
 *     token that outlives an hour; on failure the short-lived token is used
 *     and its real expiry is recorded honestly);
 *  5. lists the user's Pages — paginated over Graph's `after` cursors
 *     (lib/social/pageDiscovery: pinned Graph host/version, loop
 *     protection, hard page cap, never the response's own `next` URL),
 *     each request authenticating with the user token via an
 *     Authorization header (no token in any URL) and carrying
 *     appsecret_proof (HMAC-SHA256 of the token with the app secret —
 *     Meta's requirement for proving possession); a listing that stops
 *     early redirects with ?pg=partial so the UI never implies a
 *     complete inventory;
 *  6. seals every Page token with AES-256-GCM (lib/social/tokenCrypto) and
 *     saves it via saveSocialAccount — plaintext never reaches the database,
 *     and only ever under the session user verified in step 2;
 *  7. after the Facebook saves have fully succeeded, runs Instagram
 *     discovery ONLY when INSTAGRAM_SCOPES_ENABLED=1: the start route then
 *     also requests instagram_basic (nothing else — no Instagram publishing
 *     permission exists in this phase), each saved Page is asked for its
 *     linked professional (Business or Creator) account, the linked Page's
 *     token is sealed with the same AES-256-GCM scheme and the row is saved
 *     with platform "instagram". This phase can never fail the Facebook
 *     saves; its outcome rides the redirect as ?ig=connected, ?ig=none or
 *     ?ig=error. With the flag off (the default) the flow — scopes, saves
 *     and redirect flags — is identical to the original Facebook-only
 *     connect.
 *
 * No token, sealed payload or app secret is ever placed in a redirect URL,
 * a response body, or a log line — and the binding value itself never
 * leaves the server: it is only ever compared, never echoed.
 */

import { NextRequest, NextResponse } from "next/server";
import { createHmac } from "node:crypto";

import { saveSocialAccount } from "@/lib/db";
import { encryptToken } from "@/lib/social/tokenCrypto";
import { saveConnectedAccounts } from "@/lib/social/accountConnect";
import { instagramScopesEnabled } from "@/lib/social/oauthScopes";
import { rateLimitHeaders } from "@/lib/social/oauthStart";
import { oauthBindingMatches, oauthStatesMatch } from "@/lib/social/oauthState";
import { fetchFacebookPages } from "@/lib/social/pageDiscovery";
import { upgradeToLongLivedToken } from "@/lib/social/tokenUpgrade";
import { resolveUserId } from "@/lib/server/session";
import {
  createRateLimiter,
  getClientKey,
  loadGuardConfig,
} from "@/lib/server/requestGuard";

/** Same Graph version the token exchange already used. */
const GRAPH = "https://graph.facebook.com/v25.0";

/** Short-lived code-exchange tokens last ~1 hour. (The long-lived fallback moved to lib/social/tokenUpgrade with the upgrade itself — Task 30R/D5.) */
const SHORT_LIVED_FALLBACK_SECONDS = 60 * 60;

const SITE_URL = process.env.NEXT_PUBLIC_SITE_URL ?? "http://localhost:3000";

/**
 * Hard per-client ceiling for callback hits per minute (Task 4 of the
 * security hardening): a genuine Facebook redirect lands here once or
 * twice, so twenty is already generous for a human retrying — and it
 * bounds how often one client can trigger token-exchange attempts and
 * Graph discovery work.
 */
const OAUTH_CALLBACK_PER_CLIENT_MINUTE_CAP = 20;

/** Shared across requests so the counters survive between calls. */
const guardConfig = loadGuardConfig(process.env);

/**
 * Dedicated limiter: this instance (and its buckets) is entirely separate
 * from the OAuth START route's limiter — exhausting one never touches the
 * other.
 */
const limiter = createRateLimiter({
  perClient: Math.min(guardConfig.perClientPerMinute, OAUTH_CALLBACK_PER_CLIENT_MINUTE_CAP),
  global: guardConfig.globalPerMinute,
});

/**
 * Sends the browser back to the app with a status flag. The one-time
 * state cookie itself is cleared in ONE place for every exit path of
 * this route — GET's clearing helper (Task 6) — so it is deliberately
 * not cleared here any more.
 */
function redirectWithStatus(params: Record<string, string>): NextResponse {
  const url = new URL("/", SITE_URL);

  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, value);
  }

  return NextResponse.redirect(url.toString());
}

/**
 * The one consistent cookie-clearing helper (Task 6): every response
 * leaving this route passes through it, so no exit path — JSON error,
 * redirect, the rate-limited 429 or success — can leave the one-time
 * state cookie behind.
 *
 * Next's `delete(name)` serialises `Path=/` (the default its cookie
 * normaliser applies when no path is given), which matches the
 * `path: "/"` the OAuth start route sets the cookie with: same name +
 * path is exactly what a browser needs to recognise and remove the
 * ORIGINAL cookie, so the deletion actually lands.
 *
 * Nothing secret is touched here: only the cookie's name, never its
 * value.
 */
function clearStateCookie(response: NextResponse): NextResponse {
  response.cookies.delete("facebook_oauth_state");
  return response;
}

/**
 * The exported entry point, kept as a thin wrapper on purpose: the only
 * thing it does beyond dispatching is clear the state cookie on the way
 * OUT, which structurally guarantees every callback exit path below —
 * missing/mismatched state, a missing session or a foreign binding,
 * token-exchange failure, account discovery failure, account saving
 * failure, rate limiting, success — clears it too (Task 6). The binding
 * cookie is deliberately NOT cleared here: unlike the state it is not a
 * one-time challenge (it carries only the initiating user id, is
 * re-minted on every start, and self-expires with the same Max-Age).
 */
export async function GET(request: NextRequest) {
  const response = await handleCallback(request);

  // The single clearing call site of this route.
  return clearStateCookie(response);
}

/** Every callback exit returns through GET's clearing helper above. */
async function handleCallback(request: NextRequest): Promise<NextResponse> {
  // Rate limit first: the cheapest check, before state validation, the
  // token exchange or any Instagram discovery work. A genuine Facebook
  // redirect lands here once or twice and passes well under the budget;
  // only abusive traffic ever sees 429. (Rate limiting only — no origin
  // gate here, so valid OAuth redirects from facebook.com cannot break.)
  const decision = limiter.check(getClientKey(request.headers));

  if (!decision.allowed) {
    // Logged without any client-supplied payload, like the other routes.
    console.warn("[Supreme AI] Rate limit hit on /api/auth/facebook/callback.");
    return NextResponse.json(
      {
        success: false,
        message: "Too many login attempts. Please wait a moment and try again.",
      },
      { status: 429, headers: rateLimitHeaders(decision, Date.now()) },
    );
  }

  const { searchParams } = new URL(request.url);

  const code = searchParams.get("code");
  const state = searchParams.get("state");
  const savedState = request.cookies.get("facebook_oauth_state")?.value;

  // Timing-safe state check (Task 5): both values are validated as the
  // 64-char lowercase hex the start route mints and then compared in
  // constant time, so malformed, missing, unequal or mismatched values
  // all fail closed with this same 400 — and response timing leaks
  // nothing about how close a guess was. Cookie cleanup below is
  // untouched (Task 6's scope).
  if (!code || !state || !savedState || !oauthStatesMatch(state, savedState)) {
    return NextResponse.json(
      { success: false, message: "Invalid Facebook OAuth response" },
      { status: 400 },
    );
  }

  // --- Session + binding (Task 25) -----------------------------------------
  // The caller is re-derived from the CURRENT session — never from a
  // query parameter, request header or body field — and must match the
  // binding the start route stored for this attempt. A flow started by
  // one account can therefore never save into another, and a callback
  // with no session at all has no owner to save for. Both checks run
  // BEFORE the token exchange, so an unauthorised callback does no
  // Facebook work and never sees a provider response.
  const userId = await resolveUserId(request.headers);

  if (userId === null) {
    // Fail closed: without a validated session there is no owner to save
    // these accounts under, so the connect flow stops here (the same
    // flag the UI already renders honestly).
    return redirectWithStatus({ fb_error: "auth-required" });
  }

  const binding = request.cookies.get("facebook_oauth_binding")?.value;

  if (!oauthBindingMatches(binding, userId)) {
    // Missing (expired, cleared, or minted before this task) or issued
    // to a different account: this OAuth attempt does not belong to the
    // session that is asking to complete it. Static flag only — the
    // binding value is never echoed anywhere.
    return redirectWithStatus({ fb_error: "auth-mismatch" });
  }

  const appId = process.env.FACEBOOK_APP_ID;
  const appSecret = process.env.FACEBOOK_APP_SECRET;
  const redirectUri = process.env.FACEBOOK_REDIRECT_URI;

  if (!appId || !appSecret || !redirectUri) {
    return NextResponse.json(
      { success: false, message: "Facebook OAuth is not configured" },
      { status: 500 },
    );
  }

  // --- 1. Short-lived token exchange (behaviour preserved) ----------------
  const tokenUrl = new URL(`${GRAPH}/oauth/access_token`);

  tokenUrl.search = new URLSearchParams({
    client_id: appId,
    client_secret: appSecret,
    redirect_uri: redirectUri,
    code,
  }).toString();

  let tokenData: {
    access_token?: unknown;
    expires_in?: unknown;
  };

  try {
    const tokenResponse = await fetch(tokenUrl, { cache: "no-store" });
    tokenData = await tokenResponse.json();

    if (!tokenResponse.ok || typeof tokenData.access_token !== "string") {
      return NextResponse.json(
        { success: false, message: "Facebook token exchange failed" },
        { status: 400 },
      );
    }
  } catch {
    return NextResponse.json(
      { success: false, message: "Facebook connection failed" },
      { status: 500 },
    );
  }

  let userToken = tokenData.access_token;
  let expiresInSeconds =
    typeof tokenData.expires_in === "number"
      ? tokenData.expires_in
      : SHORT_LIVED_FALLBACK_SECONDS;

  // --- 2. Long-lived upgrade (best effort) --------------------------------
  // Extracted in Task 30R (D5) so both outcomes are unit-tested: a
  // successful swap (long token + real expiry) and every failure mode
  // returning the short-lived token and ITS expiry untouched. A failed
  // upgrade is not fatal: the short-lived token still works now, and
  // token_expires_at below records exactly how long it will last.
  const upgraded = await upgradeToLongLivedToken({
    userToken,
    expiresInSeconds,
    appId,
    appSecret,
    graphBase: GRAPH,
  });

  userToken = upgraded.userToken;
  expiresInSeconds = upgraded.expiresInSeconds;

  // --- 3. List Pages (paginated, Task 30R/D1) -----------------------------
  // The listing lives in lib/social/pageDiscovery: requests are built
  // only from this route's pinned Graph base (host + /vX.Y enforced in
  // the module), authenticate with the user token via an Authorization
  // header — so no token ever appears in a URL — and carry appsecret_proof
  // (HMAC-SHA256 of the token with the app secret) on EVERY request.
  // Pagination follows only the Graph-provided `after` cursor, never the
  // response's own `next` URL, with loop protection and a hard page cap;
  // a failure after page 1 keeps the rows already found and flags the
  // result partial (?pg=partial below) instead of claiming completeness.
  const appsecretProof = createHmac("sha256", appSecret)
    .update(userToken)
    .digest("hex");

  const discovery = await fetchFacebookPages({
    userToken,
    appsecretProof,
    graphBase: GRAPH,
  });

  if (discovery.kind === "network-error") {
    console.error("[Supreme AI] Facebook page list failed (network error)");
    return redirectWithStatus({ fb_error: "pages-unavailable" });
  }

  if (discovery.kind === "failed") {
    // Log the Graph error code only — never the token or the proof.
    console.error(
      `[Supreme AI] Facebook page list failed (HTTP ${discovery.status}, code ${discovery.graphCode})`,
    );
    return redirectWithStatus({ fb_error: "pages-unavailable" });
  }

  if (discovery.pages.length === 0) {
    // Honest state: this account manages no Facebook Page, so there is
    // nothing a Page-based publisher could post to. (Module contract:
    // pagination is only ever "partial" once at least one row exists,
    // so an empty result here is a genuine, complete zero-Page answer.)
    return redirectWithStatus({ fb_error: "no-pages" });
  }

  const pages = discovery.pages;

  // --- 4. Seal and save accounts, then discover Instagram (flag-gated) ----
  const expiresAt = new Date(Date.now() + expiresInSeconds * 1000).toISOString();
  // `userId` is the verified session identity resolved above (Tasks 23 +
  // 25): accounts are only ever saved for the signed-in user whose
  // session both started and completed this flow — no fallback identity
  // exists anywhere in this route, and the binding check above already
  // proved the two belong together.

  // Facebook Pages are saved first and unconditionally; the Instagram
  // phase runs strictly afterwards, only with the server-side flag on,
  // and can never fail or undo the Facebook result (see accountConnect).
  const outcome = await saveConnectedAccounts({
    pages,
    userId,
    tokenExpiresAt: expiresAt,
    instagramEnabled: instagramScopesEnabled(),
    userToken,
    appsecretProof,
    seal: encryptToken,
    save: saveSocialAccount,
    graphBase: GRAPH,
  });

  if (outcome.facebookFailure !== null) {
    const failure = outcome.facebookFailure;

    if (failure.reason === "crypto") {
      // Key configuration problem — the message names the env var only.
      console.error(
        `[Supreme AI] Facebook connect: token encryption failed — ${failure.message}`,
      );
    } else if (failure.reason === "save") {
      console.error("[Supreme AI] Facebook connect: saving accounts failed");
    }
    // reason "zero" stays silent, exactly like the original flow.

    return redirectWithStatus({ fb_error: "save-failed" });
  }

  // Safe to log: account count only, no tokens or secrets.
  console.log(
    `[Supreme AI] Facebook connect: ${outcome.facebookSaved} page account(s) saved for ${userId}`,
  );

  const flags: Record<string, string> = {
    fb: "connected",
    n: String(outcome.facebookSaved),
  };

  if (discovery.pagination === "partial") {
    // Task 30R (D1): the listing stopped early (page cap, cursor loop or
    // a failed follow-up request), so the saved count is NOT a complete
    // inventory of the account's Pages — the UI must say so rather than
    // imply completeness. Counts only; never a token or cursor value.
    flags.pg = "partial";
  }

  if (outcome.instagram.status !== "off") {
    // Counts and status only — never a token, username or sealed payload.
    console.log(
      `[Supreme AI] Instagram connect: status=${outcome.instagram.status}, saved=${outcome.instagram.saved}, page errors=${outcome.instagram.errorPages}, malformed=${outcome.instagram.malformedPages}`,
    );
    flags.ig = outcome.instagram.status;
  }

  return redirectWithStatus(flags);
}
