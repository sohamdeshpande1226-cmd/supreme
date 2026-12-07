/**
 * Pure Better Auth option builder (Task 20 — initial setup).
 *
 * Everything here is data plus env parsing: no better-auth initialization,
 * no database access, no ambient environment reads (the env record is
 * injected so tests can drive every branch). Runtime wiring lives in
 * ./auth.ts; the Next route handler lives in
 * src/app/api/auth/[...all]/route.ts.
 *
 * Security posture pinned here (and asserted by tests/better-auth-config.test.ts):
 *
 *   - We never ship a fallback secret. `secret` stays undefined unless the
 *     operator set BETTER_AUTH_SECRET; in production better-auth refuses to
 *     initialize with its built-in default key, and the route answers an
 *     honest 503 instead of minting sessions under a public key (fail closed).
 *   - Secure cookies in production. httpOnly + SameSite=Lax are better-auth
 *     library defaults; `useSecureCookies` adds the Secure flag and the
 *     __Secure- cookie-name prefix.
 *   - Trusted origins reuse the scheduler guard's ALLOWED_ORIGINS parsing
 *     (single source of truth with requestGuard) and add loopback wildcard
 *     patterns in development only — the same dev policy evaluateOrigin uses.
 *   - `advanced.database.validateSchema: false` guarantees better-auth never
 *     introspects live database metadata during initialization, so `next build`
 *     and server boot stay free of database connections.
 *   - Password login is OFF. A Google social provider is registered ONLY
 *     when GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are both present (see
 *     buildSocialProviders) — never half-configured, never with invented
 *     credentials. The sign-in UI exists today: AuthCard (/login and /signup,
 *     Task 27) calls POST /api/auth/login/google and hands the reader to
 *     Google, and session consumption is read-only — the header LogoMenu
 *     probes GET /api/auth/get-session solely to decide whether to show its
 *     Sign out control (Task 19B). Neither UI ever mints, stores or displays
 *     an identity; identity stays server-side with resolveUserId.
 *   - Sessions are DATABASE-BACKED opaque tokens (better-auth default): the
 *     cookie carries a random token validated server-side against the
 *     session table. No JWT plugin is used — revocation, expiry and
 *     validation all stay server-side and there is no demonstrated
 *     requirement for stateless tokens. Expiry/update age and cookie
 *     attributes (HttpOnly, SameSite=Lax, Secure in production) are pinned
 *     explicitly below rather than left to library defaults.
 *   - Telemetry stays explicitly disabled (it is opt-in upstream; pinned so
 *     it can never flip on).
 *   - This module must keep zero references to any caller identity:
 *     identity is resolved exclusively by the session module
 *     (resolveUserId, backed by resolveAuthSession since Task 23), and no
 *     auth config or auth code may substitute for it.
 */

import type { BetterAuthOptions } from "better-auth";

import { loadGuardConfig } from "./requestGuard.ts";

/** Environment shape accepted by the builder (matches loadGuardConfig). */
export type AuthEnv = Record<string, string | undefined>;

/**
 * Loopback origins allowed in development, any port. Mirrors the scheduler
 * guard's dev policy (requestGuard LOOPBACK_HOSTS); better-auth matches them
 * with wildcard patterns.
 */
const DEV_LOOPBACK_ORIGINS = [
  "http://localhost:*",
  "http://127.0.0.1:*",
  "http://[::1]:*",
  "http://0.0.0.0:*",
];

/** Default base URL — matches the Next.js dev server. */
export const DEFAULT_BASE_URL = "http://localhost:3000";

/**
 * Rate limit for better-auth's own /api/auth/* endpoints (per IP, in-memory,
 * per server instance). Adds to — never replaces — the scheduler request
 * guards in requestGuard.ts.
 */
export const AUTH_RATE_LIMIT = { window: 60, max: 30 } as const;

/**
 * Session lifetime in seconds — 7 days.
 *
 * better-auth's documented default, set explicitly so the policy is pinned
 * and reviewed rather than inherited. Expired sessions fail validation
 * server-side regardless of what the cookie claims.
 */
export const SESSION_EXPIRES_IN = 60 * 60 * 24 * 7;

/**
 * Session refresh cadence in seconds — 1 day.
 *
 * An active session's expiry is extended server-side at most once per this
 * interval (better-auth's documented default, pinned explicitly). Must not
 * exceed SESSION_EXPIRES_IN.
 */
export const SESSION_UPDATE_AGE = 60 * 60 * 24;

/**
 * Origins better-auth may accept browser requests from.
 *
 * Production: exactly what the operator configured in ALLOWED_ORIGINS
 * (plus the baseURL origin, which better-auth adds itself).
 * Development: configured origins plus loopback on any port.
 */
export function buildTrustedOrigins(env: AuthEnv): string[] {
  const guard = loadGuardConfig(env);
  const origins = [...(guard.allowedOrigins ?? [])];

  if (guard.isDevelopment) {
    origins.push(...DEV_LOOPBACK_ORIGINS);
  }

  return origins;
}

/**
 * Google provider credentials, or undefined when either value is missing.
 *
 * A half-configured provider (ID without secret, or vice versa) would fail
 * only at sign-in time with a confusing Google error, so both values must be
 * present before the provider is registered at all. With no credentials the
 * provider is simply absent: build, boot, and /api/auth/* keep working, and
 * Google sign-in stays unavailable rather than half-working. The values come
 * from GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET (server-side only) and are
 * never written into this repository.
 */
export function buildSocialProviders(
  env: AuthEnv,
): BetterAuthOptions["socialProviders"] {
  const clientId = env.GOOGLE_CLIENT_ID?.trim();
  const clientSecret = env.GOOGLE_CLIENT_SECRET?.trim();

  if (!clientId || !clientSecret) return undefined;

  return { google: { clientId, clientSecret } };
}

/** Builds the better-auth options object for the given environment. */
export function buildAuthOptions(env: AuthEnv): BetterAuthOptions {
  const isProduction = env.NODE_ENV === "production";

  return {    // Undefined unless the operator set it. In dev, better-auth falls back to
    // its built-in development secret (with a warning); in production that
    // fallback throws at initialization, which the lazy getAuth() wrapper
    // turns into an honest 503 — fail closed, never a default key.
    secret: env.BETTER_AUTH_SECRET,
    baseURL: env.BETTER_AUTH_URL ?? DEFAULT_BASE_URL,
    trustedOrigins: buildTrustedOrigins(env),
    // Password login stays off. The Google provider is added only when both
    // credentials exist (buildSocialProviders). AuthCard starts that flow, and
    // LogoMenu reads the session (GET /api/auth/get-session) only to gate its
    // Sign out entry (Task 19B) — no UI ever mints or stores an identity.
    emailAndPassword: { enabled: false },
    socialProviders: buildSocialProviders(env),
    // Database-backed sessions with an explicitly pinned policy (constants
    // above): 7-day expiry, server-side refresh at most once per day.
    session: {
      expiresIn: SESSION_EXPIRES_IN,
      updateAge: SESSION_UPDATE_AGE,
    },
    rateLimit: {
      enabled: true,
      window: AUTH_RATE_LIMIT.window,
      max: AUTH_RATE_LIMIT.max,
    },
    // Anonymous telemetry is opt-in upstream; pinned off so it cannot flip on.
    telemetry: { enabled: false },
    advanced: {
      // Secure (+ __Secure- prefixed) cookies in production. Dev stays on
      // plain http, where Secure cookies would be dropped on non-localhost
      // hosts.
      useSecureCookies: isProduction,
      // Cookie attributes pinned explicitly instead of inherited from
      // library defaults: HttpOnly keeps the session token away from
      // JavaScript (XSS); SameSite=Lax sends it on top-level navigation
      // (the OAuth callback is a top-level GET) but never with cross-site
      // POSTs (CSRF). The Secure flag is not listed here — it comes from
      // useSecureCookies above, and this spread only touches the keys
      // named, so secure/secure-prefix behavior is unaffected.
      defaultCookieAttributes: {
        httpOnly: true,
        sameSite: "lax",
      },
      // better-auth's init-time schema validation reads live database
      // metadata. Disabled so initialization — including `next build` —
      // never opens a database connection. Queries only become possible
      // when login is enabled in a later, approved stage.
      database: { validateSchema: false },
    },
  };
}
