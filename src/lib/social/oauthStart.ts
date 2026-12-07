/**
 * Decision core of GET /api/auth/facebook — the Facebook OAuth start route.
 *
 * Pure and fully injected (env values, origin/rate decisions, the clock and
 * the state generator are all passed in), so the exact redirect behaviour
 * can be unit tested without loading the route module — which the plain
 * Node test runner cannot resolve (the `@/*` path alias and `next/server`).
 * The route itself stays a thin wire-up of requestGuard -> here -> response.
 *
 * WHAT THIS HARDENS (Task 3 of the social-scheduler security hardening)
 *  - origin-blocked requests never reach the redirect builder and never
 *    spend rate-limit quota (requestGuard.evaluateOrigin decides first);
 *  - a dedicated limiter, wired by the route, caps how often one client
 *    can mint state cookies / consent redirects per minute;
 *  - only `node:crypto` is imported — no secrets here, and nothing
 *    client-supplied is ever copied into the redirect: the caller cannot
 *    influence client_id, redirect_uri, response_type, scope or state.
 *
 * WHAT IT PRESERVES, byte for byte (asserted by tests/oauth-start.test.ts)
 *  - the consent URL and its exact five-parameter set;
 *  - the scope string the route passes in — built by
 *    buildFacebookScopes(instagramScopesEnabled()), so the Instagram
 *    feature-flag behaviour lives untouched in oauthScopes.ts;
 *  - the facebook_oauth_state cookie options (httpOnly, SameSite=Lax,
 *    Path=/, Max-Age=600, Secure in production);
 *  - the 500 "Facebook OAuth is not configured" answer.
 *
 * SESSION + BINDING (Task 25): starting a connect requires a valid
 * Better Auth session. The session's user id — resolved by the route,
 * never client-supplied — is passed in as `userId`; a null id stops the
 * flow before any state is minted ("unauthenticated"), and a redirect
 * returns it as `binding`, which the route stores in the
 * facebook_oauth_binding cookie for the callback to verify against its
 * own session. The rate key from getClientKey remains a quota hint,
 * never proof of who the caller is.
 */

import { randomBytes } from "node:crypto";

/**
 * Structurally mirrors requestGuard's RateLimitDecision (kept local so this
 * module has no alias imports and stays directly loadable by tests).
 */
export interface OAuthRateDecision {
  allowed: boolean;
  limit: number;
  remaining: number;
  /** Epoch ms when the current window ends. */
  resetAt: number;
  scope: "client" | "global";
}

export interface OAuthStartInput {
  /** Server env only — FACEBOOK_APP_ID, never anything from the client. */
  appId: string | undefined;
  /** Server env only — FACEBOOK_REDIRECT_URI. */
  redirectUri: string | undefined;
  /** Exact consent scope string; passed through verbatim, never edited here. */
  scope: string;
  /** From requestGuard.evaluateOrigin. */
  originAllowed: boolean;
  /**
   * Runs the route's dedicated limiter. Called ONLY after the origin
   * passed, so origin rejects never spend rate-limit quota.
   */
  checkRate: () => OAuthRateDecision;
  /** Drives the cookie's Secure flag (NODE_ENV === "production"). */
  isProduction: boolean;
  /**
   * The authenticated caller's id from resolveUserId (Task 25), or null
   * when no session exists. Server-derived only — the route passes the
   * validated session's id, never a client-supplied value. Null stops
   * the flow before any state is minted.
   */
  userId: string | null;
  /** Injectable for deterministic tests; defaults to 32 random bytes, hex. */
  newState?: () => string;
  /** Injectable clock for deterministic Retry-After math; defaults to Date.now. */
  now?: () => number;
}

export type OAuthStartOutcome =
  | { kind: "origin-blocked" }
  | { kind: "rate-limited"; rate: OAuthRateDecision; headers: Record<string, string> }
  | { kind: "unauthenticated" }
  | { kind: "not-configured" }
  | {
      kind: "redirect";
      location: string;
      state: string;
      /**
       * The session user id this connect attempt belongs to (Task 25) —
       * stored in the binding cookie by the route, verified by the
       * callback before anything is saved.
       */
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
 * The 429 header set (X-RateLimit-* + Retry-After) computed from a rate
 * decision. Shared by the Facebook OAuth start and callback routes (the
 * callback's guard imports it) so every OAuth 429 reports limits
 * identically; the start route returns it inside its rate-limited
 * outcome, which is what the tests pin.
 */
export function rateLimitHeaders(rate: OAuthRateDecision, nowMs: number): Record<string, string> {
  const retryAfterSeconds = Math.max(1, Math.ceil((rate.resetAt - nowMs) / 1000));

  return {
    "X-RateLimit-Limit": String(rate.limit),
    "X-RateLimit-Remaining": String(Math.max(0, rate.remaining)),
    "X-RateLimit-Reset": String(Math.ceil(rate.resetAt / 1000)),
    "Retry-After": String(retryAfterSeconds),
  };
}

function defaultNewState(): string {
  return randomBytes(32).toString("hex");
}

/**
 * Decides how /api/auth/facebook answers one request, in this order:
 * origin -> rate limit -> session -> configuration -> redirect.
 *
 * The route maps the outcome to a response; nothing here touches
 * Next.js or the database. The session id is resolved by the route and
 * only checked for presence here — this module never reads a header,
 * a cookie or any client input itself.
 */
export function resolveOAuthStart(input: OAuthStartInput): OAuthStartOutcome {
  if (!input.originAllowed) {
    return { kind: "origin-blocked" };
  }

  const rate = input.checkRate();

  if (!rate.allowed) {
    const nowMs = (input.now ?? Date.now)();
    return { kind: "rate-limited", rate, headers: rateLimitHeaders(rate, nowMs) };
  }

  // Task 25: no signed-in user, no connect — and no state is minted for
  // a caller who could never prove ownership of the flow afterwards.
  if (input.userId === null) {
    return { kind: "unauthenticated" };
  }

  if (!input.appId || !input.redirectUri) {
    return { kind: "not-configured" };
  }

  const state = (input.newState ?? defaultNewState)();

  // Same five parameters, same order of construction, same Facebook
  // endpoint as before the hardening — only the caller is now guarded.
  const params = new URLSearchParams({
    client_id: input.appId,
    redirect_uri: input.redirectUri,
    state,
    response_type: "code",
    scope: input.scope,
  });

  return {
    kind: "redirect",
    location: `https://www.facebook.com/dialog/oauth?${params.toString()}`,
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
