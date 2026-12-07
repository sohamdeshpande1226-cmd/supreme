/**
 * Current-session endpoint (Task 22).
 *
 * GET returns the caller's authenticated session as a safe allowlist —
 * user id/name/email/verification/image and session expiry/creation times
 * only; the opaque session token, ip address and user agent are dropped
 * by construction (see describeSession).
 *
 * Unauthenticated callers (including every request before the database
 * migration exists) receive an honest 401 with `authenticated: false` —
 * fail closed, never a fallback identity. Identity is derived solely
 * from resolveAuthSession() reading better-auth's own signed cookie;
 * no header, query or body value is consulted.
 */

import { describeSession } from "@/lib/server/authActions";
import { resolveAuthSession } from "@/lib/server/authSession";

const NO_STORE = { "Cache-Control": "no-store" };

export async function GET(request: Request): Promise<Response> {
  const result = await resolveAuthSession(request.headers);
  const described = describeSession(result);

  if (!described.authenticated) {
    return Response.json(described, { status: 401, headers: NO_STORE });
  }

  return Response.json(described, { status: 200, headers: NO_STORE });
}
