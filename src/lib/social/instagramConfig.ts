/**
 * Independent Instagram Meta App credentials (Task 40).
 *
 * The connected-accounts work so far was built against ONE Meta app —
 * the Facebook app — because Instagram discovery (Task: Instagram Phase 1)
 * rides inside the Facebook-consent flow: `instagram_basic` is requested
 * during the Facebook connect when the operator opts in with
 * INSTAGRAM_SCOPES_ENABLED="1".
 *
 * Task 40 prepares the path the dedicated Instagram app will take
 * (Task 41 = the Instagram OAuth flow itself, which is NOT built yet —
 * nothing here enables an Instagram sign-in, a connection, or any
 * publishing). The credentials for that dedicated app are loaded
 * INDEPENDENTLY of Facebook's:
 *
 *  - INSTAGRAM_APP_ID, INSTAGRAM_APP_SECRET and INSTAGRAM_REDIRECT_URI
 *    are read on their own; the Facebook variables are never read here
 *    and are never a fallback — an incomplete Instagram configuration is
 *    an honest "not configured" result, not a silent Facebook reuse;
 *  - the secret never leaves this module in any result, message or log —
 *    failures name the MISSING variable only, never any value present;
 *  - values are validated the same way the rest of the server treats
 *    origins/callbacks: an absolute http(s) URL, http only for loopback
 *    (the same LOOPBACK_HOSTS policy requestGuard applies in
 *    development), no userinfo or fragment.
 *
 * Callers that need Instagram credentials (the Task 41 routes) branch on
 * `ok` exactly like the Google provider branches on absent credentials:
 * missing pieces produce an absent feature with a stable honest message,
 * never half-working login or a borrowed Facebook identity.
 */

export interface InstagramCredentials {
  appId: string;
  appSecret: string;
  redirectUri: string;
}

export type InstagramCredentialReason =
  | "missing-app-id"
  | "missing-app-secret"
  | "missing-redirect-uri"
  | "invalid-redirect-uri";

export type InstagramCredentialsResult =
  | { ok: true; credentials: InstagramCredentials }
  | { ok: false; reason: InstagramCredentialReason; message: string };

/** Stable, honest failure copy — names the problem, never a value. */
const MESSAGES: Record<InstagramCredentialReason, string> = {
  "missing-app-id":
    "Instagram sign-in is not configured: INSTAGRAM_APP_ID is not set.",
  "missing-app-secret":
    "Instagram sign-in is not configured: INSTAGRAM_APP_SECRET is not set.",
  "missing-redirect-uri":
    "Instagram sign-in is not configured: INSTAGRAM_REDIRECT_URI is not set.",
  "invalid-redirect-uri":
    "Instagram sign-in is not configured: INSTAGRAM_REDIRECT_URI is not a valid absolute http(s) URL.",
};

/**
 * Same loopback policy as requestGuard's development origins, applied to a
 * redirect target: plain http is tolerated only against a loopback host —
 * an OAuth redirect over clear http elsewhere would carry the code and the
 * state token in the open.
 */
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1", "0.0.0.0"]);

/** Trim, treat a whitespace-only value as absent. */
function read(value: string | undefined): string {
  return value?.trim() ?? "";
}

/**
 * Validates the redirect target the way the server treats origins:
 * absolute http(s) URL, no userinfo, no fragment, http allowed only
 * against loopback. Returns the normalized URL (or null). Never throws.
 */
export function validateInstagramRedirectUri(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }

  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.username !== "" || url.password !== "") return null;
  if (url.hash !== "") return null;
  if (url.protocol === "http:" && !LOOPBACK_HOSTS.has(url.hostname.toLowerCase())) {
    return null;
  }

  return url.toString();
}

/**
 * Reads and validates the dedicated Instagram app credentials.
 *
 * Never touches FACEBOOK_* (no silent fallback — an incomplete Instagram
 * configuration is an explicit "not configured" result), never reads
 * client state, never throws, and reports failures with stable messages
 * that name the missing variable only.
 */
export function buildInstagramCredentials(
  env: Record<string, string | undefined>,
): InstagramCredentialsResult {
  const appId = read(env.INSTAGRAM_APP_ID);
  const appSecret = read(env.INSTAGRAM_APP_SECRET);
  const redirectRaw = read(env.INSTAGRAM_REDIRECT_URI);

  if (appId === "") {
    return { ok: false, reason: "missing-app-id", message: MESSAGES["missing-app-id"] };
  }
  if (appSecret === "") {
    return { ok: false, reason: "missing-app-secret", message: MESSAGES["missing-app-secret"] };
  }
  if (redirectRaw === "") {
    return {
      ok: false,
      reason: "missing-redirect-uri",
      message: MESSAGES["missing-redirect-uri"],
    };
  }

  const redirectUri = validateInstagramRedirectUri(redirectRaw);
  if (redirectUri === null) {
    return {
      ok: false,
      reason: "invalid-redirect-uri",
      message: MESSAGES["invalid-redirect-uri"],
    };
  }

  return { ok: true, credentials: { appId, appSecret, redirectUri } };
}
