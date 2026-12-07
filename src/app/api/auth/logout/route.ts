/**
 * Sign-out (Task 22).
 *
 * POST ends the current session through Better Auth's official API: the
 * session row is revoked server-side and the response carries the
 * cookie-clearing Set-Cookie headers, which are forwarded below. Logout is
 * idempotent — a request without a session cookie performs zero database
 * work and still succeeds. `disableRedirect: true` keeps any provider
 * end-session URL as response data instead of a Location header.
 *
 * No request body is read; identity never comes from client input.
 */

import { endSession } from "@/lib/server/authActions";

const NO_STORE = { "Cache-Control": "no-store" };

export async function POST(request: Request): Promise<Response> {
  const outcome = await endSession(request.headers, process.env);

  if (!outcome.ok) {
    const message = outcome.reason === "not-configured"
      ? "Authentication is not configured"
      : "Sign-out is temporarily unavailable";
    return Response.json({ success: false, message }, {
      status: 503,
      headers: NO_STORE,
    });
  }

  const response = Response.json(
    { success: true, url: outcome.url },
    { status: 200, headers: NO_STORE },
  );
  for (const cookie of outcome.setCookies) {
    response.headers.append("set-cookie", cookie);
  }
  return response;
}
