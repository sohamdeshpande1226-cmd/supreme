/**
 * Centralized caller identity for the scheduler API (Task 23).
 *
 * ===========================================================================
 *  AUTHENTICATED IDENTITY ONLY — NO FALLBACK, FAILS CLOSED.
 * ===========================================================================
 *
 * WHAT THIS IS
 *  The single source of truth for "who is making this request". Identity is
 *  derived exclusively from resolveAuthSession() (authSession.ts), which
 *  wraps Better Auth's official session reader: the library reads its own
 *  signed, HttpOnly session cookie from the request headers and validates
 *  the opaque token against the database. This module returns that
 *  session's own user id, or null. There is no development, shared or
 *  default user of any kind — the former hardcoded fallback is gone.
 *
 * WHAT THIS IS NOT
 *  - It does NOT read identity from any header value, query parameter or
 *    request body. A client-supplied user id in a request header, query or
 *    body field can never become identity; only the server-side validated
 *    session can (better-auth reads its own signed cookie — anything else
 *    in the headers is passed through untouched and never interpreted).
 *  - It never mints, guesses or defaults an identity: an absent, expired,
 *    forged or not-yet-migratable session all resolve to null, and every
 *    caller must treat null as "unauthenticated" and refuse the request.
 *
 * FAIL CLOSED
 *  Missing configuration (no database URL or auth secret), missing session
 *  tables before the approved migration, and expired or forged cookies all
 *  surface as null through resolveAuthSession()'s fail-closed contract. No
 *  database read or write ever happens under a made-up user id.
 *
 * CALL SITES (each handles null before touching the database)
 *  - src/app/api/publish-logs/route.ts           (GET          → 401)
 *  - src/app/api/social-accounts/route.ts        (GET          → 401)
 *  - src/app/api/scheduled-posts/route.ts        (GET, POST    → 401)
 *  - src/app/api/scheduled-posts/[id]/route.ts   (PATCH, DELETE→ 401)
 *  - src/app/api/auth/facebook/route.ts          (GET start    → 401)
 *  - src/app/api/auth/facebook/callback/route.ts (redirect fb_error=auth-required)
 *
 *  Scheduler origin-gates shipped with Task 24; Facebook OAuth flow
 *  changes (session-gated start, user-bound state) shipped with Task 25;
 *  the login UI that actually obtains the session is Task 27.
 *
 * SERVER-ONLY BY DESIGN
 *  Lives in src/lib/server/ alongside requestGuard.ts: server-side only.
 *  Its single import is the sibling authSession module — framework-free
 *  and loadable by the plain Node test runner — with no browser globals
 *  and no NEXT_PUBLIC_* variables; nothing here may ever be imported from
 *  a client component. (The `server-only` package import is deliberately
 *  NOT used: that package is not installed on disk — Next.js aliases it
 *  only inside its own build — so importing it would make this module
 *  unloadable by tests. Placement, documentation and the source-scanning
 *  tests in tests/session.test.ts carry the guarantee instead.)
 *
 * KEEP IN SYNC
 *  The six call sites above resolve their caller through this function —
 *  no route spells an inline identity literal and no route reads an
 *  identity-bearing header (tests/route-identity.test.ts pins both). Any
 *  NEW route needing an identity must resolve it here too, never from a
 *  literal, a header, a query parameter or a body field.
 */

import { resolveAuthSession, type SessionApi } from "./authSession.ts";

/**
 * Returns the authenticated caller's user id, or null.
 *
 * Identity comes exclusively from the validated Better Auth session;
 * every failure path returns null — never a fallback identity.
 *
 * @param requestHeaders `request.headers` of the incoming route-handler
 *   request. Forwarded untouched to resolveAuthSession so better-auth can
 *   read its own signed cookie; no header value is interpreted as identity
 *   here.
 * @param api optional injection point for tests; production callers omit
 *   it and use the shared lazy Better Auth instance.
 * @returns the session's user id, or null when the caller is
 *   unauthenticated, the session is expired or invalid, or configuration
 *   or tables are missing (fail closed).
 * @throws TypeError when the reader is missing or malformed, so a caller
 *   passing the wrong argument fails loudly instead of silently receiving
 *   an identity.
 */
export async function resolveUserId(
  requestHeaders: Headers,
  api?: SessionApi,
): Promise<string | null> {
  if (!requestHeaders || typeof requestHeaders.get !== "function") {
    throw new TypeError(
      "resolveUserId: a headers reader is required (pass request.headers)",
    );
  }

  const result = await resolveAuthSession(requestHeaders, api);

  if (!result || !result.session || !result.user) {
    return null;
  }

  return result.user.id;
}
