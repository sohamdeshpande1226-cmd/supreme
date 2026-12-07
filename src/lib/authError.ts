/**
 * Reader-facing copy for OAuth callback failures (Task 27).
 *
 * A failed Google callback redirects to /login?error=<code>, where the code
 * is a stable machine-readable string chosen by better-auth or the provider.
 * This module maps the codes we can honestly explain to one actionable
 * sentence. Anything else - including a code we have never seen - falls back
 * to a single generic line, so a hostile or unexpected query value can only
 * ever reach the reader through this allowlist: raw codes and provider
 * `error_description` text are never echoed back.
 */

const MESSAGES: Record<string, string> = {
  access_denied:
    "You didn't finish signing in with Google. Nothing was changed - try again whenever you're ready.",
  state_mismatch:
    "That sign-in request could not be verified, so it was cancelled. Please try again.",
  no_code: "Google did not send a sign-in response. Please try again.",
  invalid_code:
    "Google's sign-in response could not be accepted. Please try again.",
  unable_to_get_user_info:
    "Google answered, but your account details could not be read. Please try again.",
  oauth_provider_not_found:
    "Google sign-in is not available on this deployment.",
  email_not_found:
    "Your Google account did not share an email address, which signing in requires.",
  email_not_verified:
    "Your Google account's email address is not verified. Verify it with Google, then try again.",
  email_does_not_match:
    "That Google account is already linked to a different sign-in.",
  account_already_linked_to_different_user:
    "That Google account is already linked to a different sign-in.",
  internal_server_error:
    "Sign-in could not be completed because of a server problem. Please try again.",
};

const FALLBACK = "Sign-in could not be completed. Please try again.";

/**
 * Returns the message for an OAuth error code, or null when there is no
 * error to report. Unknown codes get the honest fallback, never a guess.
 */
export function describeOAuthError(code: string | null | undefined): string | null {
  if (!code) return null;
  return MESSAGES[code] ?? FALLBACK;
}
