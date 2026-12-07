/**
 * Server-only authenticated-session reader (Task 21).
 *
 * WHAT THIS IS
 *   A thin wrapper around Better Auth's official `auth.api.getSession()`:
 *   the request's headers are handed to the library so it can read the
 *   session cookie (HttpOnly, SameSite=Lax, Secure in production) and
 *   validate the opaque token against the session table server-side.
 *   The result is `{ session, user }` for a valid session, or null.
 *
 * WHAT THIS IS NOT
 *   - It is not itself an identity: it returns the validated session (or
 *     null) and never a user id. The scheduler's caller identity
 *     (resolveUserId in the session module) derives from this helper
 *     since Task 23, and no route imports this module directly —
 *     identity flows through resolveUserId only.
 *   - It reads NO identity from headers, query parameters or request
 *     bodies. The headers argument is passed through to better-auth
 *     verbatim so the library can extract its own signed cookie; any
 *     client-supplied user id in a header, query or body field is never
 *     consulted here.
 *
 * FAIL CLOSED
 *   Every failure — missing configuration (no database URL or secret),
 *   missing tables before the approved migration, expired or forged
 *   cookies — resolves to `null`: no session and no user identity. There
 *   is deliberately no fallback identity of any kind.
 *
 * WHY NO JWT
 *   Sessions are database-backed opaque tokens (better-auth's default;
 *   no JWT plugin is configured). That gives server-side expiry,
 *   immediate revocation and a single validation path against data we
 *   already store. A stateless token would add signing/rotation code and
 *   a revocation problem without any demonstrated requirement — the app
 *   has one database, one server and no edge/multi-region reads.
 *
 * SERVER-ONLY BY PLACEMENT
 *   Like the modules around it, this file must never be imported from a
 *   client component; the source-scanning tests carry that guarantee (the
 *   `server-only` package cannot load under the plain Node test runner).
 */

import { getAuth } from "./auth.ts";

/**
 * A validated session (`{ session, user }`) or null. The `| null` is
 * explicit so the contract stays "null means no identity" regardless of
 * how the installed better-auth version spells its own return type.
 */
export type AuthSessionResult =
  | Awaited<ReturnType<ReturnType<typeof getAuth>["api"]["getSession"]>>
  | null;

/**
 * The slice of better-auth's API this helper needs. Narrow on purpose:
 * tests inject a fake to prove the null / fail-closed behaviour without
 * ever touching a database.
 */
export interface SessionApi {
  getSession(input: { headers: Headers }): Promise<AuthSessionResult>;
}

/**
 * Returns the authenticated session for this request, or null.
 *
 * @param requestHeaders the incoming request's headers
 *   (`request.headers`). Passed through untouched — better-auth reads
 *   its own session cookie from them; no header value is interpreted as
 *   identity by this module.
 * @param api optional injection point for tests; production callers omit
 *   it and use the shared lazy Better Auth instance.
 */
export async function resolveAuthSession(
  requestHeaders: Headers,
  api?: SessionApi,
): Promise<AuthSessionResult> {
  try {
    if (api) return await api.getSession({ headers: requestHeaders });
    return await getAuth().api.getSession({ headers: requestHeaders });
  } catch {
    // Fail closed: configuration errors, pre-migration schema errors and
    // validation failures all mean "no identity" — never a fallback.
    return null;
  }
}
