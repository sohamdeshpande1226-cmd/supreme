/**
 * Facebook Login scope strings for the scheduler's connect flow.
 *
 * Pure and side-effect free so the tests can pin the exact consent string:
 * adding a scope must be a deliberate, reviewed change, never a silent one.
 *
 * Server-side only — read from process.env by the OAuth start route. The
 * flag is deliberately NOT NEXT_PUBLIC_* (nothing here ships to a browser).
 */

/**
 * Scopes requested by the original Facebook-only connect, in the order they
 * have always been sent. Never reordered or removed: the consent screen and
 * the saved-account behaviour depend on them.
 */
export const FACEBOOK_BASE_SCOPES = [
  "public_profile",
  "pages_show_list",
  "pages_read_engagement",
  "pages_manage_posts",
] as const;

/**
 * The only Instagram permission Instagram Phase 1 asks for: reading a
 * professional account's basic identity during discovery. Instagram
 * publishing permissions are deliberately absent from this phase — see
 * the Instagram readiness notes.
 */
export const INSTAGRAM_BASIC_SCOPE = "instagram_basic";

/**
 * Server-side feature flag for the Instagram scopes. OFF unless
 * INSTAGRAM_SCOPES_ENABLED is exactly "1" — with the flag off the consent
 * URL is byte-identical to the original Facebook-only flow, so existing
 * Facebook connecting cannot change by accident.
 */
export function instagramScopesEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return env.INSTAGRAM_SCOPES_ENABLED === "1";
}

/**
 * The `scope` parameter for /api/auth/facebook. Flag off → the exact
 * legacy string; flag on → legacy scopes plus instagram_basic (and
 * nothing else — no Instagram publishing permission in this phase).
 */
export function buildFacebookScopes(instagramEnabled: boolean): string {
  const scopes: string[] = [...FACEBOOK_BASE_SCOPES];

  if (instagramEnabled) {
    scopes.push(INSTAGRAM_BASIC_SCOPE);
  }

  return scopes.join(",");
}
