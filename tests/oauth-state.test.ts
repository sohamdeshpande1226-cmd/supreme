/**
 * Tests for Task 5 of the social-scheduler security hardening: the
 * timing-safe Facebook OAuth state comparison.
 *
 * Behavioural half (src/lib/social/oauthState.ts loads directly — it
 * depends on nothing but node:crypto):
 *   - matching values pass;
 *   - mismatching values (including a one-byte near-miss at the very
 *     end) fail;
 *   - missing, non-string, malformed and unequal-length values all fail
 *     CLOSED — false, never a throw, never a different signal;
 *   - the expected format is exactly what the start route mints: a real
 *     randomBytes(32).toString("hex") must validate (format coupling).
 *
 * Wiring half (source scan of the callback route): the plain
 * `state !== savedState` compare is gone, the timing-safe call is in
 * place, and everything the task must NOT touch — rate limit, cookie
 * cleanup, token exchange, error messages — is still there.
 */

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  OAUTH_STATE_HEX_LENGTH,
  isExpectedOAuthState,
  oauthBindingMatches,
  oauthStatesMatch,
} from "../src/lib/social/oauthState.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

const ROUTE = readFileSync(
  path.join(ROOT, "src", "app", "api", "auth", "facebook", "callback", "route.ts"),
  "utf8",
);
const MODULE = readFileSync(
  path.join(ROOT, "src", "lib", "social", "oauthState.ts"),
  "utf8",
);

/** A well-formed state, exactly as the start route mints one. */
const STATE = randomBytes(32).toString("hex");
const OTHER_STATE = randomBytes(32).toString("hex");

function nearMiss(value: string): string {
  // Same length, one byte flipped in the LAST position — the worst case
  // for a short-circuiting compare, and the one timing-safe equality
  // exists to handle.
  const last = value.at(-1)!;
  return value.slice(0, -1) + (last === "0" ? "1" : "0");
}

/* --- matching / mismatching ---------------------------------------------- */

test("matching well-formed states pass", () => {
  assert.equal(oauthStatesMatch(STATE, STATE), true);
  assert.equal(oauthStatesMatch(OTHER_STATE, OTHER_STATE), true);
});

test("mismatching states fail, including a last-byte near-miss", () => {
  assert.equal(oauthStatesMatch(STATE, OTHER_STATE), false);
  assert.equal(oauthStatesMatch(STATE, nearMiss(STATE)), false);
  assert.equal(oauthStatesMatch(nearMiss(STATE), STATE), false);
});

/* --- missing / malformed / unequal length --------------------------------- */

test("missing or non-string values fail closed", () => {
  const missing: unknown[] = [undefined, null, "", 0, 42, {}, []];

  for (const value of missing) {
    assert.equal(oauthStatesMatch(value, STATE), false, `a=${String(value)}`);
    assert.equal(oauthStatesMatch(STATE, value), false, `b=${String(value)}`);
    assert.equal(oauthStatesMatch(value, value), false, `both=${String(value)}`);
  }
});

test("malformed values fail closed — never a throw, never a pass", () => {
  const malformed: string[] = [
    "z".repeat(64), // not hex
    `${STATE.slice(0, 63)}g`, // one bad character
    STATE.slice(0, 63), // 63 chars — odd, too short
    `${STATE}0`, // 65 chars — too long
    STATE.toUpperCase(), // uppercase is not the minted format
    `0x${STATE.slice(0, 62)}`, // prefix junk
    "ab12cd34", // short but otherwise valid hex
    " ", // whitespace
  ];

  for (const value of malformed) {
    assert.doesNotThrow(() => oauthStatesMatch(value, STATE));
    assert.equal(oauthStatesMatch(value, STATE), false, value);
    assert.equal(oauthStatesMatch(STATE, value), false, value);
    assert.equal(oauthStatesMatch(value, value), false, `${value} vs itself`);
  }
});

test("unequal-length values fail closed before any byte comparison", () => {
  const shortHex = STATE.slice(0, 32); // 16 bytes of valid lowercase hex
  const longHex = `${STATE}00`; // 33 bytes of valid lowercase hex

  assert.equal(oauthStatesMatch(STATE, shortHex), false);
  assert.equal(oauthStatesMatch(shortHex, STATE), false);
  assert.equal(oauthStatesMatch(STATE, longHex), false);
  assert.equal(oauthStatesMatch(longHex, STATE), false);
});

test("the expected format is exactly what the start route mints", () => {
  assert.equal(OAUTH_STATE_HEX_LENGTH, 64, "32 random bytes as hex");
  assert.equal(isExpectedOAuthState(STATE), true);
  assert.equal(isExpectedOAuthState(randomBytes(32).toString("hex")), true);
  assert.equal(isExpectedOAuthState(OTHER_STATE), true);

  assert.equal(isExpectedOAuthState(undefined), false);
  assert.equal(isExpectedOAuthState(123), false);
  assert.equal(isExpectedOAuthState(randomBytes(16).toString("hex")), false);
});

/* --- OAuth binding: session id vs binding cookie (Task 25) ----------------- */

test("a binding that equals the session user id passes", () => {
  assert.equal(oauthBindingMatches("user-abc123", "user-abc123"), true);
  assert.equal(oauthBindingMatches(STATE, STATE), true, "any equal strings pass");
});

test("a binding for a DIFFERENT user fails, including a last-byte near-miss", () => {
  assert.equal(oauthBindingMatches("user-abc123", "user-abc124"), false);
  assert.equal(oauthBindingMatches("user-abc12X", "user-abc12Y"), false);
  assert.equal(oauthBindingMatches(nearMiss("user-abc123"), "user-abc123"), false);
  assert.equal(oauthBindingMatches("user", "user-abc123"), false, "unequal length");
});

test("missing, empty or non-string bindings fail closed", () => {
  const missing: unknown[] = [undefined, null, "", 0, 42, {}, []];

  for (const value of missing) {
    assert.equal(oauthBindingMatches(value, "user-abc123"), false, `a=${String(value)}`);
    assert.doesNotThrow(() => oauthBindingMatches(value, "user-abc123"));
  }

  // An empty session id can never match anything either.
  assert.equal(oauthBindingMatches("user-abc123", ""), false);
});

/* --- route wiring (source scan) ------------------------------------------- */

test("the callback route uses the timing-safe comparison, not the plain one", () => {
  assert.ok(
    ROUTE.includes('from "@/lib/social/oauthState"'),
    "state module imported",
  );
  assert.ok(
    ROUTE.includes("!oauthStatesMatch(state, savedState)"),
    "condition calls the timing-safe comparison",
  );
  assert.ok(
    !ROUTE.includes("state !== savedState"),
    "plain short-circuiting compare removed",
  );
});

test("the module compares with crypto.timingSafeEqual, length-checked first", () => {
  assert.ok(
    MODULE.includes('import { timingSafeEqual } from "node:crypto"'),
    "Node's timingSafeEqual is the comparison primitive",
  );
  assert.ok(MODULE.includes("provided.length !== expected.length"), "length checked");
  const lengthAt = MODULE.indexOf("provided.length !== expected.length");
  const equalAt = MODULE.indexOf("timingSafeEqual(provided, expected)");
  assert.ok(lengthAt > 0 && equalAt > lengthAt, "length check precedes timingSafeEqual");
});

test("the callback verifies the binding against its session before saving", () => {
  assert.ok(
    ROUTE.includes("oauthBindingMatches(binding, userId)"),
    "the session id and the binding are compared",
  );
  assert.ok(ROUTE.includes('fb_error: "auth-mismatch"'), "mismatch exit exists");

  // Order: session first, then binding, then the token exchange and the
  // save — an unauthorised callback never reaches Facebook or the store.
  const sessionAt = ROUTE.indexOf("await resolveUserId(request.headers)");
  const bindingAt = ROUTE.indexOf("oauthBindingMatches(binding, userId)");
  const exchangeAt = ROUTE.indexOf("const tokenUrl");
  const saveAt = ROUTE.indexOf("await saveConnectedAccounts");

  assert.ok(sessionAt > 0, "session resolved in the callback");
  assert.ok(bindingAt > sessionAt, "binding compared after the session");
  assert.ok(exchangeAt > bindingAt, "binding checked before the token exchange");
  assert.ok(saveAt > bindingAt, "binding checked before any save");
  assert.ok(!ROUTE.includes("${binding}"), "the binding value is never echoed");
});

test("everything else in the callback is untouched", () => {
  // Rate limit (Task 4), error contract, cookie cleanup (Task 6 scope)
  // and the token exchange must all still be exactly as they were.
  assert.ok(ROUTE.includes("limiter.check("), "rate limit still first");
  assert.ok(ROUTE.includes("!code ||"), "code presence still required");
  assert.ok(ROUTE.includes('"Invalid Facebook OAuth response"'), "400 message unchanged");
  assert.ok(ROUTE.includes("status: 400"), "status unchanged");
  assert.ok(
    ROUTE.includes('response.cookies.delete("facebook_oauth_state")'),
    "cookie cleanup untouched (Task 6)",
  );
  assert.ok(ROUTE.includes("graph.facebook.com"), "token exchange untouched");
  assert.ok(ROUTE.includes('"Facebook token exchange failed"'), "error path untouched");
  assert.ok(ROUTE.includes("saveConnectedAccounts"), "account saving untouched");
});
