import { NextResponse } from "next/server";
import { buildFacebookScopes, instagramScopesEnabled } from "@/lib/social/oauthScopes";
import { resolveOAuthStart } from "@/lib/social/oauthStart";
import { resolveUserId } from "@/lib/server/session";
import {
  createRateLimiter,
  evaluateOrigin,
  getClientKey,
  loadGuardConfig,
} from "@/lib/server/requestGuard";

/**
 * GET /api/auth/facebook — starts the Facebook connect flow.
 *
 * Hardened (Task 3 of the social-scheduler security hardening): an origin
 * check and a dedicated rate limit run before anything else happens. The
 * OAuth flow itself is unchanged — same consent URL and five-parameter
 * set, same scope string (the Instagram flag behaviour still lives in
 * buildFacebookScopes(instagramScopesEnabled())), same
 * facebook_oauth_state cookie options, same 500 when not configured.
 * The decision logic lives in lib/social/oauthStart.ts so it stays unit
 * tested; this file only wires it to the incoming request.
 *
 * SESSION + BINDING (Task 25): only a signed-in user may start a
 * connect. The caller's id comes exclusively from resolveUserId (the
 * validated Better Auth session — never a header, query or body value)
 * and is passed to the decision core, which refuses with
 * "unauthenticated" when it is null (mapped to 401 below). On redirect
 * the same id is stored in the facebook_oauth_binding cookie — same
 * options and Max-Age as the state cookie — so the callback can prove
 * this attempt was started by the session that later saves the account.
 * getClientKey's value remains a rate-limiting hint, never proof of
 * who the caller is, and no client-supplied value is copied into the
 * redirect or either cookie.
 */

/**
 * Hard per-client ceiling for OAuth starts per minute. Starting a login is
 * a rare human action, so even an operator raising RATE_LIMIT_PER_MINUTE
 * cannot make this route mint consent redirects without bound.
 */
const OAUTH_PER_CLIENT_MINUTE_CAP = 10;

/** Shared across requests so the counters survive between calls (as chat's). */
const guardConfig = loadGuardConfig(process.env);

/** Dedicated limiter — OAuth gets its own bucket, separate from chat's. */
const limiter = createRateLimiter({
  perClient: Math.min(guardConfig.perClientPerMinute, OAUTH_PER_CLIENT_MINUTE_CAP),
  global: guardConfig.globalPerMinute,
});

export async function GET(request: Request) {
  const originDecision = evaluateOrigin({
    origin: request.headers.get("origin"),
    host: request.headers.get("host"),
    config: guardConfig,
  });

  // Task 25: session identity for the state binding — resolved only
  // once the origin passed, so an origin-blocked request does no
  // session work. Fail-closed null flows into the decision core below.
  const userId = originDecision.allowed
    ? await resolveUserId(request.headers)
    : null;

  const outcome = resolveOAuthStart({
    appId: process.env.FACEBOOK_APP_ID,
    redirectUri: process.env.FACEBOOK_REDIRECT_URI,
    scope: buildFacebookScopes(instagramScopesEnabled()),
    originAllowed: originDecision.allowed,
    userId,
    checkRate: () => limiter.check(getClientKey(request.headers)),
    isProduction: process.env.NODE_ENV === "production",
  });

  switch (outcome.kind) {
    case "origin-blocked":
      return NextResponse.json(
        { success: false, message: "This origin is not allowed to start Facebook login." },
        { status: 403 },
      );

    case "rate-limited":
      // Logged without any client-supplied payload, like the chat route.
      console.warn("[Supreme AI] Rate limit hit on /api/auth/facebook.");
      return NextResponse.json(
        {
          success: false,
          message: "Too many login attempts. Please wait a moment and try again.",
        },
        { status: 429, headers: outcome.headers },
      );

    case "unauthenticated":
      // No session, no connect: the flow mints no state and no binding
      // for a caller with no owner to bind them to. Fixed message —
      // nothing client-supplied is echoed back.
      return NextResponse.json(
        { success: false, message: "You must be signed in to connect Facebook." },
        { status: 401 },
      );

    case "not-configured":
      // Same status and message as before the hardening.
      return NextResponse.json(
        { success: false, message: "Facebook OAuth is not configured" },
        { status: 500 },
      );

    case "redirect": {
      const response = NextResponse.redirect(outcome.location);
      response.cookies.set("facebook_oauth_state", outcome.state, outcome.cookie);
      // Task 25: bind this attempt to the user who started it — the
      // callback requires this to equal the id of the session it serves
      // before any Facebook account is read or saved.
      response.cookies.set("facebook_oauth_binding", outcome.binding, outcome.cookie);
      return response;
    }
  }
}
