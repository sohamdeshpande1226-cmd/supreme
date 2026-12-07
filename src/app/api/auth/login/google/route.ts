/**
 * Google sign-in initiation (Task 22).
 *
 * POST starts Better Auth's official Google flow and returns the Google
 * authorization URL as JSON for the caller to navigate to; the AuthCard
 * sign-in UI (/login and /signup, Task 27) makes this call and then leaves
 * for Google's consent screen. No request body is read: nothing
 * client-supplied can influence identity here. Session cookies and state
 * travel only inside the headers forwarded to better-auth.
 *
 * All failures are honest 503s with stable messages — configuration,
 * missing credentials, or pre-migration state storage — and never leak
 * internals. Credentials stay in the server-side auth config.
 */

import { initiateGoogleSignIn } from "@/lib/server/authActions";

const NO_STORE = { "Cache-Control": "no-store" };

function unavailable(message: string): Response {
  return Response.json({ success: false, message }, {
    status: 503,
    headers: NO_STORE,
  });
}

export async function POST(request: Request): Promise<Response> {
  const outcome = await initiateGoogleSignIn(request.headers, process.env);

  if (!outcome.ok) {
    switch (outcome.reason) {
      case "google-not-configured":
        return unavailable("Google sign-in is not configured");
      case "not-configured":
        return unavailable("Authentication is not configured");
      default:
        return unavailable("Sign-in is temporarily unavailable");
    }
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
