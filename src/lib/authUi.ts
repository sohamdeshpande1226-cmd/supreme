/**
 * Session-aware sign-out UI decisions (Task 19B).
 *
 * Pure response classification for the header menu's two server calls —
 * nothing here validates, mints or stores an identity:
 *
 *   - hasServerSession() classifies the payload of the official
 *     `GET /api/auth/get-session` endpoint (served by the existing
 *     src/app/api/auth/[...all] catch-all): the endpoint's real answer
 *     is `{ session, user }` or null, exactly as its own OpenAPI schema
 *     states. Every other shape — an error body, a pre-migration 500, a
 *     probe that could not complete — counts as "no session", so the
 *     menu never offers sign-out for a session it cannot see.
 *   - logoutOutcome() classifies the answer of the existing
 *     `POST /api/auth/logout` route: only `200` with `success: true`
 *     means the reader is signed out. Every other answer keeps the
 *     signed-in UI and carries the SERVER's own honest message (the
 *     route answers "Authentication is not configured" or "Sign-out is
 *     temporarily unavailable"), falling back to that same second
 *     message when the response body carries no usable one — the
 *     fallback is byte-identical to the route's own copy, so the two
 *     can never drift.
 *
 * Cookie validation stays entirely server-side (Better Auth reads its
 * own signed HttpOnly cookie); this module only reads what the server
 * chose to return. Behavioural tests: tests/logout-ui.test.ts.
 */

export type LogoutOutcome = { ok: true } | { ok: false; message: string };

/**
 * Honest failure copy — byte-identical to the logout route's own
 * "Sign-out is temporarily unavailable", so client and server wording
 * stay one sentence. Exported so the no-response path can reach it
 * without rewording (and without narrowing a union by hand).
 */
export const LOGOUT_FALLBACK_MESSAGE = "Sign-out is temporarily unavailable";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * True only when a get-session payload is the endpoint's real
 * `{ session, user }` answer. Null (signed out), an error body, or any
 * other garbage returns false — the caller then shows the existing
 * "Sign in" entry and never an invented session.
 */
export function hasServerSession(payload: unknown): boolean {
  if (!isRecord(payload)) return false;
  return isRecord(payload.session) && isRecord(payload.user);
}

/**
 * The verdict for POST /api/auth/logout: `ok` only for a genuine
 * `200` + `success: true` answer. Failures carry the server's message
 * when it is a non-empty string, else the honest fallback — never a
 * claim that sign-out completed. A `status` of 0 (no response at all —
 * network or parse failure) classifies as an ordinary failure.
 */
export function logoutOutcome(status: number, payload: unknown): LogoutOutcome {
  if (status === 200 && isRecord(payload) && payload.success === true) {
    return { ok: true };
  }

  const message =
    isRecord(payload) && typeof payload.message === "string"
      ? payload.message.trim()
      : "";

  return { ok: false, message: message || LOGOUT_FALLBACK_MESSAGE };
}
