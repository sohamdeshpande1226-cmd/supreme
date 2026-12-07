/**
 * Timing-safe verification of the Facebook OAuth `state` parameter
 * (Task 5 of the social-scheduler security hardening).
 *
 * WHY THIS EXISTS
 *  The callback used to compare with `state !== savedState`. A plain
 *  string compare short-circuits on the first differing byte, so an
 *  attacker who can measure response times learns how many leading bytes
 *  of the state they guessed correctly and could walk the value byte by
 *  byte. `crypto.timingSafeEqual` compares in constant time instead.
 *
 *  Before comparing, BOTH values are validated: non-empty strings in the
 *  exact format the start route mints (32 random bytes as 64 lowercase
 *  hex characters) with equal byte lengths. Anything malformed, missing,
 *  unequal or mismatched fails CLOSED with the callback's ordinary 400 —
 *  never a throw, never a different status that would tell a prober
 *  which check rejected them.
 *
 *  The strict format also refuses cookie-fixation attempts: a planted
 *  cookie that is not a well-formed state (a short value, uppercase hex,
 *  junk) can never match, no matter what the query string carries.
 *
 * FORMAT COUPLING
 *  The start route mints state with `randomBytes(32).toString("hex")`
 *  (src/lib/social/oauthStart.ts). If that ever changes length,
 *  verification here fails closed — every callback would 400, loudly —
 *  and both sides must be updated together. tests/oauth-state.test.ts
 *  pins this by minting a real state and checking it validates.
 *
 * NOT authentication: this only proves the callback answers a challenge
 * this server started minutes ago. It is CSRF protection for the OAuth
 * redirect, nothing more.
 *
 * Server-side only; depends on nothing but the node:crypto builtin, so
 * the plain Node test runner loads it directly.
 */

import { timingSafeEqual } from "node:crypto";

/** 32 random bytes as lowercase hex — exactly what the start route mints. */
export const OAUTH_STATE_HEX_LENGTH = 64;

const OAUTH_STATE_PATTERN = new RegExp(`^[0-9a-f]{${OAUTH_STATE_HEX_LENGTH}}$`);

/** True only for a non-empty string in the exact minted state format. */
export function isExpectedOAuthState(value: unknown): value is string {
  return typeof value === "string" && OAUTH_STATE_PATTERN.test(value);
}

/**
 * Constant-time equality for two OAuth state values.
 *
 * Returns false — and never throws — for anything missing, not a string,
 * not well-formed hex of the expected length, or of unequal byte length.
 * Only two well-formed, equal-length values ever reach `timingSafeEqual`.
 */
export function oauthStatesMatch(a: unknown, b: unknown): boolean {
  if (!isExpectedOAuthState(a) || !isExpectedOAuthState(b)) {
    return false;
  }

  const provided = Buffer.from(a, "hex");
  const expected = Buffer.from(b, "hex");

  // timingSafeEqual throws on length mismatch, so lengths are checked
  // first — the same guard publishLogic's authoriseCron uses. The strict
  // hex format above already pins both sides to 32 bytes (and therefore
  // non-empty); this explicit check keeps that invariant local and stays
  // correct even if the format ever loosens.
  if (provided.length !== expected.length) {
    return false;
  }

  return timingSafeEqual(provided, expected);
}

/**
 * Constant-time check that the OAuth binding cookie carries the same user
 * as the CURRENT session (Task 25 — connecting Facebook to the
 * authenticated user).
 *
 * The start route stores the session user id in the
 * facebook_oauth_binding cookie alongside the one-time state cookie; the
 * callback re-derives its caller from the session it is serving and
 * requires the two to agree BEFORE any Facebook account can be saved —
 * so a flow started by one account can never write into another, even
 * if the state cookie itself were somehow replayed into a different
 * session.
 *
 * Missing, empty, non-string or simply different values fail closed with
 * false — never a throw — and lengths are checked before
 * `timingSafeEqual`, so the comparison stays constant time for user ids
 * of any shape.
 */
export function oauthBindingMatches(
  binding: unknown,
  sessionUserId: string,
): boolean {
  if (typeof binding !== "string" || binding.length === 0) {
    return false;
  }

  if (sessionUserId.length === 0) {
    return false;
  }

  const bound = Buffer.from(binding, "utf8");
  const owner = Buffer.from(sessionUserId, "utf8");

  if (bound.length !== owner.length) {
    return false;
  }

  return timingSafeEqual(bound, owner);
}
