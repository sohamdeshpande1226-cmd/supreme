import { NextResponse } from "next/server";
import {
  INSTAGRAM_START_PER_CLIENT_MINUTE_CAP,
  INSTAGRAM_STATE_COOKIE,
  INSTAGRAM_BINDING_COOKIE,
  resolveInstagramStart,
} from "@/lib/social/instagramOAuth";
import { resolveUserId } from "@/lib/server/session";
import {
  createRateLimiter,
  evaluateOrigin,
  getClientKey,
  loadGuardConfig,
} from "@/lib/server/requestGuard";

/**
 * GET /api/auth/instagram — starts the dedicated Instagram connect flow.
 *
 * Instagram OAuth (Task 41), fully independent of the Facebook connect:
 * the dedicated Instagram Meta App configured by INSTAGRAM_APP_ID /
 * INSTAGRAM_APP_SECRET / INSTAGRAM_REDIRECT_URI (Task 40) — Facebook's
 * credentials are never read here and never a fallback. Hardened exactly
 * like the Facebook start: origin gate, per-client rate limit and an
 * authenticated session are required before any state is minted; the
 * session's user id binds the attempt for the callback.
 *
 * NOT a Facebook flow: this route never touches FACEBOOK_*, never calls
 * Facebook, and changes nothing about /api/auth/facebook. Instagram media
 * publishing does not exist (Task 41 carries connection-only).
 */

/** Shared across requests so the counters survive between calls. */
const guardConfig = loadGuardConfig(process.env);

/** Dedicated limiter — Instagram OAuth gets its own bucket. */
const limiter = createRateLimiter({
  perClient: Math.min(
    guardConfig.perClientPerMinute,
    INSTAGRAM_START_PER_CLIENT_MINUTE_CAP,
  ),
  global: guardConfig.globalPerMinute,
});

export async function GET(request: Request) {
  const originDecision = evaluateOrigin({
    origin: request.headers.get("origin"),
    host: request.headers.get("host"),
    config: guardConfig,
  });

  const userId = originDecision.allowed
    ? await resolveUserId(request.headers)
    : null;

  const outcome = resolveInstagramStart({
    originAllowed: originDecision.allowed,
    userId,
    checkRate: () => limiter.check(getClientKey(request.headers)),
    isProduction: process.env.NODE_ENV === "production",
    env: process.env,
  });

  switch (outcome.kind) {
    case "origin-blocked":
      return NextResponse.json(
        { success: false, message: "This origin is not allowed to start Instagram login." },
        { status: 403 },
      );

    case "rate-limited":
      console.warn("[Supreme AI] Rate limit hit on /api/auth/instagram.");
      return NextResponse.json(
        {
          success: false,
          message: "Too many login attempts. Please wait a moment and try again.",
        },
        { status: 429, headers: outcome.headers },
      );

    case "unauthenticated":
      return NextResponse.json(
        { success: false, message: "You must be signed in to connect Instagram." },
        { status: 401 },
      );

    case "not-configured":
      // An incomplete Instagram Meta App configuration is an honest
      // "not configured" answer — never a Facebook fallback, never a
      // half-working redirect.
      return NextResponse.json(
        { success: false, message: outcome.message },
        { status: 503 },
      );

    case "redirect": {
      const response = NextResponse.redirect(outcome.location);
      response.cookies.set(INSTAGRAM_STATE_COOKIE, outcome.state, outcome.cookie);
      response.cookies.set(INSTAGRAM_BINDING_COOKIE, outcome.binding, outcome.cookie);
      return response;
    }
  }
}
