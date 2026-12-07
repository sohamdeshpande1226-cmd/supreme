/**
 * Server-side login/logout actions (Task 22).
 *
 * Thin wrappers around Better Auth's official direct API calls
 * (`auth.api.signInSocial`, `auth.api.signOut`) plus safe shaping of the
 * session for the current-session endpoint. Route files under src/app/api
 * keep the HTTP layer (status codes, honest messages, cookie forwarding);
 * this module holds the logic tests exercise directly.
 *
 * SECURITY PROPERTIES
 *   - Provider credentials are never referenced here: buildSocialProviders
 *     (authConfig) decides availability from injected env, and the values
 *     themselves stay inside the better-auth configuration.
 *   - Headers are only forwarded to better-auth so it can read its own
 *     signed cookies. No header, query or body value is ever interpreted
 *     as identity by this module.
 *   - Both calls pass `disableRedirect: true`, so better-auth never sets a
 *     Location header on our responses: the caller receives the provider
 *     URL as data and decides where to go. Sign-in additionally pins
 *     `errorCallbackURL` to the login page, so a failed Google callback
 *     lands on our own error copy instead of better-auth's default page.
 *   - Failures classify honestly into configuration vs runtime reasons.
 *     Details are logged message-only and never returned to clients.
 *   - Sign-out is idempotent by design: better-auth performs zero database
 *     work when no session cookie is present and still clears the cookie,
 *     so an unauthenticated sign-out succeeds safely.
 *
 * NOT YET REAL: until the reviewed database migration runs and Google
 * credentials are configured, sign-in initiation reports an honest
 * failure — no working login is claimed anywhere.
 */

import { getAuth } from "./auth.ts";
import { buildSocialProviders, type AuthEnv } from "./authConfig.ts";
import type { AuthSessionResult } from "./authSession.ts";

/** Honest failure classes; routes map them to status codes + messages. */
export type SignInFailureReason =
  | "not-configured"
  | "google-not-configured"
  | "unavailable";

export type SignOutFailureReason = "not-configured" | "unavailable";

export type SignInOutcome =
  | { ok: true; url: string; setCookies: string[] }
  | { ok: false; reason: SignInFailureReason; detail: string };

export type SignOutOutcome =
  | { ok: true; url: string | null; setCookies: string[] }
  | { ok: false; reason: SignOutFailureReason; detail: string };

/**
 * Where better-auth sends the browser when the Google callback fails.
 *
 * Root-relative on purpose: better-auth appends its `?error=<code>` to it,
 * and src/app/login maps the codes to reader-facing copy. A fixed constant
 * here means no client-supplied value can ever steer this redirect.
 */
const OAUTH_ERROR_PATH = "/login";

/** Input accepted by better-auth's sign-in endpoint for our call shape. */
interface SignInInput {
  body: {
    provider: "google";
    disableRedirect: boolean;
    errorCallbackURL: string;
  };
  headers: Headers;
  returnHeaders: true;
}

interface SignInResponse {
  url?: string;
  redirect?: boolean;
}

/**
 * The slice of better-auth's API each action needs. Narrow interfaces so
 * tests inject fakes and never touch a database; production calls use the
 * shared lazy instance instead.
 */
export interface GoogleSignInApi {
  signInSocial(input: SignInInput): Promise<{ headers: Headers; response: SignInResponse }>;
}

export interface SignOutApi {
  signOut(input: {
    body: { disableRedirect: boolean };
    headers: Headers;
    returnHeaders: true;
  }): Promise<{
    headers: Headers;
    response: { success?: boolean; url?: string };
  }>;
}

/** Message-only error text for logs — never returned to clients. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** All Set-Cookie values an upstream response wants to forward. */
function setCookiesOf(headers: Headers): string[] {
  if (typeof headers.getSetCookie === "function") return headers.getSetCookie();
  const single = headers.get("set-cookie");
  return single ? [single] : [];
}

/**
 * Starts the Google sign-in flow and returns the authorization URL.
 *
 * Layers of honest failure:
 *   1. no complete credential pair in env → "google-not-configured"
 *      (nothing is initialized, no API call happens);
 *   2. auth itself cannot initialize (e.g. database URL unset) →
 *      "not-configured";
 *   3. the upstream call fails (most commonly: state storage tables are
 *      missing before the approved migration) → "unavailable", logged
 *      message-only.
 *
 * @param requestHeaders forwarded verbatim to better-auth — it reads its
 *   own state/cookie material; nothing here trusts them as identity.
 * @param env injected configuration (routes pass process.env).
 * @param api test injection point; omitted in production.
 */
export async function initiateGoogleSignIn(
  requestHeaders: Headers,
  env: AuthEnv,
  api?: GoogleSignInApi,
): Promise<SignInOutcome> {
  if (!buildSocialProviders(env)) {
    return {
      ok: false,
      reason: "google-not-configured",
      detail: "both GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are required",
    };
  }

  let signIn: GoogleSignInApi;
  try {
    signIn = api ?? getAuth(env).api;
  } catch (error) {
    return { ok: false, reason: "not-configured", detail: messageOf(error) };
  }

  try {
    const { headers: upstream, response } = await signIn.signInSocial({
      body: {
        provider: "google",
        disableRedirect: true,
        errorCallbackURL: OAUTH_ERROR_PATH,
      },
      headers: requestHeaders,
      returnHeaders: true,
    });

    if (typeof response?.url !== "string" || !response.url) {
      return {
        ok: false,
        reason: "unavailable",
        detail: "sign-in returned no authorization URL",
      };
    }

    return { ok: true, url: response.url, setCookies: setCookiesOf(upstream) };
  } catch (error) {
    console.error(`[auth] sign-in initiation failed: ${messageOf(error)}`);
    return { ok: false, reason: "unavailable", detail: messageOf(error) };
  }
}

/**
 * Ends the current session: revokes it server-side and returns the
 * cookie-clearing Set-Cookie headers for the caller to forward.
 *
 * Never throws. A request without a session cookie performs zero database
 * work (better-auth skips it) and still succeeds — logout is idempotent.
 *
 * @param requestHeaders forwarded verbatim to better-auth.
 * @param env injected configuration (routes pass process.env).
 * @param api test injection point; omitted in production.
 */
export async function endSession(
  requestHeaders: Headers,
  env: AuthEnv,
  api?: SignOutApi,
): Promise<SignOutOutcome> {
  let signOut: SignOutApi;
  try {
    signOut = api ?? getAuth(env).api;
  } catch (error) {
    return { ok: false, reason: "not-configured", detail: messageOf(error) };
  }

  try {
    const { headers: upstream, response } = await signOut.signOut({
      body: { disableRedirect: true },
      headers: requestHeaders,
      returnHeaders: true,
    });

    return {
      ok: true,
      url: typeof response?.url === "string" ? response.url : null,
      setCookies: setCookiesOf(upstream),
    };
  } catch (error) {
    console.error(`[auth] sign-out failed: ${messageOf(error)}`);
    return { ok: false, reason: "unavailable", detail: messageOf(error) };
  }
}

/** Safe user subset returned by the session endpoint. */
export interface SafeUserInfo {
  id: string;
  name: string;
  email: string;
  emailVerified: boolean;
  image: string | null;
}

/** Safe session subset returned by the session endpoint — never a token. */
export interface SafeSessionInfo {
  expiresAt: string;
  createdAt: string | null;
}

export interface SessionDescription {
  authenticated: boolean;
  user: SafeUserInfo | null;
  session: SafeSessionInfo | null;
}

function isoDate(value: Date | string): string {
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

/**
 * Shapes a resolved session for the current-session endpoint.
 *
 * Allowlist only: user id/name/email/verification/image and session
 * expiry/creation times. The opaque session token, ip address, user agent
 * and any other field are dropped by construction — they never reach the
 * response. Unauthenticated input yields `authenticated: false` with null
 * halves; there is no fallback identity.
 */
export function describeSession(result: AuthSessionResult): SessionDescription {
  if (!result || !result.session || !result.user) {
    return { authenticated: false, user: null, session: null };
  }

  const { session, user } = result;

  return {
    authenticated: true,
    user: {
      id: user.id,
      name: user.name,
      email: user.email,
      emailVerified: Boolean(user.emailVerified),
      image: user.image ?? null,
    },
    session: {
      expiresAt: isoDate(session.expiresAt),
      createdAt: session.createdAt ? isoDate(session.createdAt) : null,
    },
  };
}
