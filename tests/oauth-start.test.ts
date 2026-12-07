/**
 * Tests for the hardened Facebook OAuth start route.
 *
 * The route module itself cannot be loaded by the plain Node runner (the
 * `@/*` alias and `next/server`), so its decision core —
 * src/lib/social/oauthStart.ts — is written as a pure, injected function
 * and tested directly here, exactly like the other scheduler route-logic
 * suites (publish-logs-request, scheduled-post-request). The route's
 * wiring is pinned by source scans at the bottom.
 *
 * Covered, per Task 3:
 *   - normal OAuth redirects: exact consent URL, five parameters, fresh
 *     64-hex state, cookie options preserved byte for byte;
 *   - scope behaviour: the flag-off legacy string and the flag-on
 *     instagram_basic string pass through verbatim (the flag itself lives
 *     in oauthScopes.ts, untouched);
 *   - invalid requests: origin-blocked (never spends quota), missing
 *     configuration (same 500 message as before);
 *   - session requirement (Task 25): a null session refuses with the
 *     "unauthenticated" outcome after the rate limit and before any
 *     state is minted, and a valid session's id rides the redirect as
 *     its `binding` for the callback to verify;
 *   - rate limiting: a real createRateLimiter instance rejects with 429
 *     metadata + Retry-After headers, per-client AND global scope, and
 *     recovers after the window;
 *   - no client-supplied identity: the redirect's parameter set is
 *     exactly the five known names, and the route source resolves
 *     identity only through resolveUserId — never from an
 *     identity-bearing header or a hardcoded literal.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  resolveOAuthStart,
  type OAuthRateDecision,
  type OAuthStartInput,
} from "../src/lib/social/oauthStart.ts";
import { createRateLimiter } from "../src/lib/server/requestGuard.ts";
import { buildFacebookScopes } from "../src/lib/social/oauthScopes.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

const APP_ID = "1234567890";
const REDIRECT_URI = "http://localhost:3000/api/auth/facebook/callback";

const ALLOWED_RATE: OAuthRateDecision = {
  allowed: true,
  limit: 10,
  remaining: 9,
  resetAt: 60_000,
  scope: "client",
};

function baseInput(overrides: Partial<OAuthStartInput> = {}): OAuthStartInput {
  return {
    appId: APP_ID,
    redirectUri: REDIRECT_URI,
    scope: buildFacebookScopes(false),
    originAllowed: true,
    userId: "session-user-1",
    checkRate: () => ALLOWED_RATE,
    isProduction: false,
    ...overrides,
  };
}

function redirectOf(input: OAuthStartInput): { url: URL; state: string } {
  const outcome = resolveOAuthStart(input);

  if (outcome.kind !== "redirect") {
    assert.fail(`expected a redirect, got ${outcome.kind}`);
  }

  return { url: new URL(outcome.location), state: outcome.state };
}

/* --- normal OAuth redirects ---------------------------------------------- */

test("normal start redirects to Facebook with the exact consent parameters", () => {
  const { url } = redirectOf(baseInput());

  assert.equal(`${url.origin}${url.pathname}`, "https://www.facebook.com/dialog/oauth");
  assert.deepEqual(
    [...url.searchParams.keys()].sort(),
    ["client_id", "redirect_uri", "response_type", "scope", "state"],
    "exactly five parameters, nothing client-influenced added",
  );
  assert.equal(url.searchParams.get("client_id"), APP_ID);
  assert.equal(url.searchParams.get("redirect_uri"), REDIRECT_URI);
  assert.equal(url.searchParams.get("response_type"), "code");
  assert.equal(url.searchParams.get("scope"), buildFacebookScopes(false));
  assert.match(url.searchParams.get("state") ?? "", /^[0-9a-f]{64}$/);
});

test("the state cookie keeps the exact pre-hardening options", () => {
  const outcome = resolveOAuthStart(baseInput());

  if (outcome.kind !== "redirect") assert.fail(outcome.kind);

  assert.deepEqual(outcome.cookie, {
    httpOnly: true,
    secure: false,
    sameSite: "lax",
    path: "/",
    maxAge: 600,
  });

  const prod = resolveOAuthStart(baseInput({ isProduction: true }));
  if (prod.kind !== "redirect") assert.fail(prod.kind);
  assert.equal(prod.cookie.secure, true, "Secure follows production, as before");
});

test("state is fresh 32-byte hex on every start (never repeats)", () => {
  const first = redirectOf(baseInput());
  const second = redirectOf(baseInput());

  assert.match(first.state, /^[0-9a-f]{64}$/);
  assert.match(second.state, /^[0-9a-f]{64}$/);
  assert.notEqual(first.state, second.state, "two starts must not share state");
});

/* --- scope / Instagram flag pass-through --------------------------------- */

test("flag-off scope string passes through verbatim (legacy consent)", () => {
  const { url } = redirectOf(baseInput({ scope: buildFacebookScopes(false) }));

  assert.equal(url.searchParams.get("scope"), buildFacebookScopes(false));
  assert.ok(
    !(url.searchParams.get("scope") ?? "").includes("instagram_basic"),
    "flag off means no instagram_basic, as before",
  );
});

test("flag-on scope string passes through verbatim (instagram_basic added)", () => {
  const flagOn = buildFacebookScopes(true);
  const { url } = redirectOf(baseInput({ scope: flagOn }));

  assert.equal(url.searchParams.get("scope"), flagOn);
  assert.ok((url.searchParams.get("scope") ?? "").includes("instagram_basic"));
  assert.ok(
    flagOn.startsWith(buildFacebookScopes(false)),
    "flag on only appends — legacy prefix untouched",
  );
});

/* --- invalid requests ----------------------------------------------------- */

test("an origin-blocked request never spends rate-limit quota", () => {
  let rateCalls = 0;
  const outcome = resolveOAuthStart(
    baseInput({
      originAllowed: false,
      checkRate: () => {
        rateCalls += 1;
        return ALLOWED_RATE;
      },
    }),
  );

  assert.equal(outcome.kind, "origin-blocked");
  assert.equal(rateCalls, 0, "the limiter must not run before the origin check");
});

test("missing configuration answers not-configured (same 500 as before)", () => {
  assert.equal(resolveOAuthStart(baseInput({ appId: undefined })).kind, "not-configured");
  assert.equal(resolveOAuthStart(baseInput({ appId: "" })).kind, "not-configured");
  assert.equal(
    resolveOAuthStart(baseInput({ redirectUri: undefined })).kind,
    "not-configured",
  );
});

/* --- session requirement and state binding (Task 25) ----------------------- */

test("missing session: refused as unauthenticated, with no state minted", () => {
  let rateCalls = 0;
  const outcome = resolveOAuthStart(
    baseInput({
      userId: null,
      checkRate: () => {
        rateCalls += 1;
        return ALLOWED_RATE;
      },
      newState: () => {
        throw new Error("no state may be minted without a session");
      },
    }),
  );

  assert.equal(outcome.kind, "unauthenticated");
  assert.equal(rateCalls, 1, "the session gate sits AFTER the rate limit");

  // The cheaper gates still win: origin-blocked and rate-limited answers
  // are unchanged even when no session exists.
  assert.equal(
    resolveOAuthStart(baseInput({ originAllowed: false, userId: null })).kind,
    "origin-blocked",
    "origin decides before the session gate",
  );
});

test("a valid session binds the redirect to that same user", () => {
  const outcome = resolveOAuthStart(baseInput({ userId: "user-42" }));

  if (outcome.kind !== "redirect") assert.fail(outcome.kind);

  assert.equal(outcome.binding, "user-42", "the session id rides as the binding");
  assert.match(outcome.state, /^[0-9a-f]{64}$/, "state format unchanged");
  // The binding shares the state cookie's options (the route reuses
  // outcome.cookie), so both live exactly as long as each other.
  assert.equal(outcome.cookie.maxAge, 600);
  assert.equal(outcome.cookie.httpOnly, true);
});

/* --- rate limiting -------------------------------------------------------- */

test("per-client budget: the N+1st start is rejected with 429 metadata", () => {
  let now = 0;
  const limiter = createRateLimiter({
    perClient: 2,
    global: 100,
    windowMs: 60_000,
    now: () => now,
  });

  const start = () =>
    resolveOAuthStart(
      baseInput({
        checkRate: () => limiter.check("ip:203.0.113.7"),
        now: () => now,
      }),
    );

  assert.equal(start().kind, "redirect");
  assert.equal(start().kind, "redirect");

  const third = start();
  assert.equal(third.kind, "rate-limited");
  if (third.kind !== "rate-limited") return;

  assert.equal(third.rate.scope, "client");
  assert.equal(third.rate.limit, 2);
  assert.equal(third.rate.remaining, 0);
  assert.equal(third.headers["X-RateLimit-Limit"], "2");
  assert.equal(third.headers["X-RateLimit-Remaining"], "0");
  assert.equal(third.headers["Retry-After"], "60");

  // A different client is unaffected by the first one's exhaustion.
  assert.equal(
    resolveOAuthStart(baseInput({ checkRate: () => limiter.check("ip:198.51.100.9") })).kind,
    "redirect",
  );

  // Window expiry recovers the original client.
  now += 60_000;
  assert.equal(start().kind, "redirect");
});

test("global ceiling: the whole process is capped too", () => {
  const now = 0;
  const limiter = createRateLimiter({
    perClient: 100,
    global: 1,
    windowMs: 60_000,
    now: () => now,
  });

  assert.equal(
    resolveOAuthStart(baseInput({ checkRate: () => limiter.check("ip:a") })).kind,
    "redirect",
  );

  const second = resolveOAuthStart(
    baseInput({ checkRate: () => limiter.check("ip:b"), now: () => now }),
  );

  assert.equal(second.kind, "rate-limited");
  if (second.kind !== "rate-limited") return;
  assert.equal(second.rate.scope, "global");
});

/* --- route wiring (source scan) ------------------------------------------- */

const ROUTE = readFileSync(
  path.join(ROOT, "src", "app", "api", "auth", "facebook", "route.ts"),
  "utf8",
);

test("the route wires requestGuard and the shared decision core", () => {
  assert.ok(ROUTE.includes('from "@/lib/server/requestGuard"'), "guard imported");
  assert.ok(ROUTE.includes('from "@/lib/social/oauthStart"'), "decision core imported");
  for (const fn of ["loadGuardConfig", "createRateLimiter", "evaluateOrigin", "getClientKey"]) {
    assert.ok(ROUTE.includes(fn), `${fn} must be used`);
  }
  assert.match(ROUTE, /Math\.min\(/, "per-client OAuth cap applied");
});

test("the route keeps the OAuth flow: scopes flag, cookie name, config 500", () => {
  assert.ok(
    ROUTE.includes("buildFacebookScopes(instagramScopesEnabled())"),
    "scope string must still come from the untouched flag helpers",
  );
  assert.ok(ROUTE.includes('"facebook_oauth_state"'), "state cookie name unchanged");
  assert.ok(
    ROUTE.includes('"Facebook OAuth is not configured"'),
    "not-configured message unchanged",
  );
});

test("the route resolves identity only through the session module (Task 25)", () => {
  assert.ok(
    ROUTE.includes('from "@/lib/server/session"'),
    "identity comes from the centralized session module",
  );
  assert.ok(
    ROUTE.includes("await resolveUserId(request.headers)"),
    "the session identity is awaited, once",
  );
  assert.equal(
    ROUTE.split("await resolveUserId(request.headers)").length - 1,
    1,
    "exactly one resolution per request",
  );
  // The fail-closed refusal itself lives in the decision core, which is
  // what the route hands the resolved id to (the core is unit-tested
  // directly above: null -> "unauthenticated", no state minted).
  const CORE = readFileSync(
    path.join(ROOT, "src", "lib", "social", "oauthStart.ts"),
    "utf8",
  );
  assert.ok(CORE.includes("input.userId === null"), "the core refuses a null session");
  const identityRead = /headers\.get\(\s*["'][^"']*(user|identity|auth)[^"']*["']/i;
  assert.equal(ROUTE.match(identityRead), null, "no identity-bearing header read");
  assert.ok(!ROUTE.includes('"test-user"'), "no hardcoded identity literal");
});

test("the route maps a missing session to 401 and stores the binding", () => {
  assert.ok(ROUTE.includes("case \"unauthenticated\":"), "the outcome is mapped");
  assert.ok(ROUTE.includes("status: 401"), "401 status");
  assert.ok(
    ROUTE.includes('message: "You must be signed in to connect Facebook."'),
    "honest, fixed 401 message — nothing echoed",
  );
  assert.ok(
    ROUTE.includes(
      'response.cookies.set("facebook_oauth_binding", outcome.binding, outcome.cookie)',
    ),
    "binding cookie stored with the state cookie's own options",
  );
  // The session gate runs only for origin-allowed requests, so an
  // origin-blocked caller still does no session work.
  assert.ok(
    ROUTE.includes("originDecision.allowed"),
    "identity is resolved behind the origin gate",
  );
});
