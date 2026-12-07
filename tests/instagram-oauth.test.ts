/**
 * Tests for Task 41 — the dedicated Instagram OAuth flow.
 *
 * Establishes the dedicated flow's contract and its safety perimeter:
 *   - the authorization URL is built only from the Task 40 validated
 *     configuration (never a client value), the state nonce follows the
 *     same 32-byte hex format as Facebook's, and cookies are
 *     HttpOnly + SameSite=Lax with a 10-minute Max-Age;
 *   - the decision ladder stops at the FIRST unmet gate (origin →
 *     rate → session → credentials), never mints for unauthenticated
 *     callers, never falls back to Facebook credentials;
 *   - payload parsers (token exchange, long-lived upgrade, me identity)
 *     are strict and fail closed — short-, missing-, numeric-user ids
 *     and printable usernames only;
 *   - the callback wires the Facebook hardening order (rate limit
 *     before state check before session+binding before any fetch),
 *     seals tokens with the AES-256-GCM vault before saving, and
 *     redirects/records no token, secret, code or sealed payload;
 *   - the banner maps the dedicated flags honestly and the Facebook
 *     connect path is byte-identical to before;
 *   - cookies are distinct from Facebook's at every site.
 *
 * No network, no Meta, no Facebook, no database — everything is pure
 * module behaviour plus source-scanning of the two routes and the
 * banner parser, in the house style.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  INSTAGRAM_AUTHORIZE_URL,
  INSTAGRAM_SCOPE,
  LONG_LIVED_FALLBACK_SECONDS,
  SHORT_LIVED_FALLBACK_SECONDS,
  buildAuthorizationLocation,
  defaultNewState,
  parseInstagramIdentity,
  parseLongLivedToken,
  parseShortLivedToken,
  resolveInstagramStart,
  type InstagramStartInput,
} from "../src/lib/social/instagramOAuth.ts";
import {
  isExpectedOAuthState,
  oauthStatesMatch,
} from "../src/lib/social/oauthState.ts";
import { describeConnectResult } from "../src/components/studio/schedulerLogic.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

const read = (relative: string) =>
  readFileSync(path.join(ROOT, relative), "utf8");

const INSTAGRAM_ENV = {
  INSTAGRAM_APP_ID: "ig-app-id-987",
  INSTAGRAM_APP_SECRET: "ig-app-secret-value",
  INSTAGRAM_REDIRECT_URI:
    "http://localhost:3000/api/auth/instagram/callback",
} as const;

const completeInput = (overrides: Partial<InstagramStartInput> = {}): InstagramStartInput => ({
  originAllowed: true,
  userId: "user-123",
  env: { ...INSTAGRAM_ENV },
  isProduction: false,
  checkRate: () => ({ allowed: true, limit: 10, remaining: 9, resetAt: Date.now() + 60_000, scope: "client" }),
  ...overrides,
});

/* --- authorization URL and scope pins -------------------------------------- */

test("the authorization URL pins the Instagram host, path and exact parameter set", () => {
  const location = buildAuthorizationLocation({
    clientId: "ig-app-id-987",
    redirectUri: "https://your-domain.com/api/auth/instagram/callback",
    state: "a".repeat(64),
  });

  assert.ok(location.startsWith(`${INSTAGRAM_AUTHORIZE_URL}?`));
  const params = new URL(location).searchParams;
  assert.deepEqual(
    Object.fromEntries(params.entries()),
    {
      client_id: "ig-app-id-987",
      redirect_uri: "https://your-domain.com/api/auth/instagram/callback",
      response_type: "code",
      scope: INSTAGRAM_SCOPE,
      state: "a".repeat(64),
    },
  );
});

test("the only scope is instagram_business_basic — no publishing permission in this phase", () => {
  assert.equal(INSTAGRAM_SCOPE, "instagram_business_basic");
});

test("the minted state nonce is 32 random bytes as lowercase hex, and round-trips", () => {
  const a = defaultNewState();
  const b = defaultNewState();

  assert.equal(a.length, 64);
  assert.ok(isExpectedOAuthState(a));
  assert.notEqual(a, b, "two mints never produce the same state");
  assert.ok(oauthStatesMatch(a, a));
  assert.ok(!oauthStatesMatch(a, b));
});

test("parseShortLivedToken accepts a valid exchange and normalizes a numeric user_id", () => {
  assert.deepEqual(parseShortLivedToken({ access_token: "abc123short", user_id: 17841405822304914 }), {
    accessToken: "abc123short",
    userId: "17841405822304914",
  });
  assert.deepEqual(parseShortLivedToken({ access_token: "abc123short", user_id: "17841405822304914" }), {
    accessToken: "abc123short",
    userId: "17841405822304914",
  });

  for (const garbage of [
    null,
    "token",
    {},
    { access_token: "abc123short" },
    { user_id: "17841405822304914" },
    { access_token: "short", user_id: "17841405822304914" },
    { access_token: "abc123short", user_id: "not-numeric" },
    { access_token: "abc123short", user_id: null },
    { access_token: 123, user_id: "17841405822304914" },
  ]) {
    assert.equal(parseShortLivedToken(garbage), null, JSON.stringify(garbage));
  }
});

test("parseLongLivedToken honors expires_in, falls back to ~60 days, and rejects garbage", () => {
  assert.deepEqual(parseLongLivedToken({ access_token: "abc123long" }), {
    accessToken: "abc123long",
    expiresInSeconds: LONG_LIVED_FALLBACK_SECONDS,
  });
  assert.deepEqual(parseLongLivedToken({ access_token: "abc123long", expires_in: 5183944 }), {
    accessToken: "abc123long",
    expiresInSeconds: 5183944,
  });
  assert.equal(SHORT_LIVED_FALLBACK_SECONDS, 3600);

  for (const garbage of [null, {}, { access_token: "short" }, { access_token: 1 }]) {
    assert.equal(parseLongLivedToken(garbage), null);
  }
});

test("parseInstagramIdentity accepts numeric user_id + printable username, rejects junk", () => {
  assert.deepEqual(parseInstagramIdentity({ user_id: 17841405822304914, username: "creator.ig" }), {
    userId: "17841405822304914",
    username: "creator.ig",
  });
  assert.deepEqual(parseInstagramIdentity({ user_id: "17841405822304914", username: "creator.ig" }), {
    userId: "17841405822304914",
    username: "creator.ig",
  });

  for (const garbage of [
    null,
    "me",
    { user_id: "not-numeric", username: "creator.ig" },
    { user_id: 17841405822304914 },
    { username: "creator.ig" },
    { user_id: 17841405822304914, username: "" },
    { user_id: 17841405822304914, username: "ab".repeat(80) }, // >128 chars rejected below
    { user_id: 17841405822304914, username: "evil\nname" },
  ]) {
    assert.equal(parseInstagramIdentity(garbage), null, JSON.stringify(garbage));
  }
});

/* --- decision ladder (exactly the Facebook order) --------------------------- */

test("an origin-blocked request never spends rate-limit or session work", () => {
  let rateCalls = 0;

  const outcome = resolveInstagramStart(
    completeInput({
      originAllowed: false,
      checkRate: () => {
        rateCalls += 1;
        return { allowed: true, limit: 10, remaining: 9, resetAt: Date.now() + 60_000, scope: "client" };
      },
    }),
  );

  assert.equal(outcome.kind, "origin-blocked");
  assert.equal(rateCalls, 0);
});

test("a rate-limited caller mints no state and gets pinned rate headers", () => {
  let stateCalls = 0;

  const outcome = resolveInstagramStart(
    completeInput({
      checkRate: () => ({
        allowed: false,
        limit: 10,
        remaining: 0,
        resetAt: now0() + 60_000,
        scope: "client",
      }),
      newState: () => {
        stateCalls += 1;
        return "x".repeat(64);
      },
      now: () => now0(),
    }),
  );

  assert.equal(outcome.kind, "rate-limited");
  if (outcome.kind === "rate-limited") {
    assert.equal(outcome.headers["Retry-After"], "60");
    assert.equal(outcome.headers["X-RateLimit-Limit"], "10");
    assert.equal(outcome.headers["X-RateLimit-Remaining"], "0");
  }
  assert.equal(stateCalls, 0);
});

const now0 = () => 1_700_000_000_000;

test("an unauthenticated caller mints no state and is refused with 401 semantics", () => {
  let stateCalls = 0;

  const outcome = resolveInstagramStart(
    completeInput({
      userId: null,
      newState: () => {
        stateCalls += 1;
        return "x".repeat(64);
      },
    }),
  );

  assert.equal(outcome.kind, "unauthenticated");
  assert.equal(stateCalls, 0);
});

test("Facebook env is never used as a fallback — an incomplete Instagram config reports not-configured", () => {
  const outcome = resolveInstagramStart(
    completeInput({
      env: {
        FACEBOOK_APP_ID: "FB-id-absolutely-unused",
        FACEBOOK_APP_SECRET: "FB-secret-unused",
      },
    }),
  );

  assert.equal(outcome.kind, "not-configured");
  if (outcome.kind === "not-configured") {
    assert.ok(outcome.message.includes("INSTAGRAM_APP_ID"));
  }
});

test("a complete Instagram config redirects with pinned scope, state and cookie options", () => {
  const outcome = resolveInstagramStart(completeInput());

  assert.equal(outcome.kind, "redirect");
  if (outcome.kind === "redirect") {
    const location = new URL(outcome.location);
    assert.ok(location.href.startsWith(`${INSTAGRAM_AUTHORIZE_URL}?`));
    assert.equal(location.searchParams.get("client_id"), INSTAGRAM_ENV.INSTAGRAM_APP_ID);
    assert.equal(
      location.searchParams.get("redirect_uri"),
      INSTAGRAM_ENV.INSTAGRAM_REDIRECT_URI,
    );
    assert.equal(location.searchParams.get("scope"), "instagram_business_basic");
    assert.equal(location.searchParams.get("response_type"), "code");
    assert.ok(isExpectedOAuthState(location.searchParams.get("state")));
    assert.equal(outcome.state, location.searchParams.get("state"));
    assert.equal(outcome.binding, "user-123");

    assert.deepEqual(outcome.cookie, {
      httpOnly: true,
      secure: false, // development env
      sameSite: "lax",
      path: "/",
      maxAge: 600,
    });

    // Non-loopback production env forces Secure on the cookie.
    const prodOutcome = resolveInstagramStart(completeInput({ isProduction: true }));
    if (prodOutcome.kind === "redirect") assert.equal(prodOutcome.cookie.secure, true);
  }
});

test("a redirect carries no Instagram or Facebook secret anywhere in its URL", () => {
  const outcome = resolveInstagramStart(completeInput());
  if (outcome.kind !== "redirect") assert.fail("expected a redirect");

  assert.ok(!outcome.location.includes(INSTAGRAM_ENV.INSTAGRAM_APP_SECRET));
  assert.ok(!outcome.location.includes("FB-secret"));
  assert.ok(!outcome.location.includes("appsecret"));
});

/* --- banner parser: dedicated flags, Instagram honesty, FB untouched -------- */

test("the dedicated flow's success flag maps to an honest connection-only banner", () => {
  const banner = describeConnectResult(new URLSearchParams("instagram=connected"));

  assert.ok(banner);
  assert.equal(banner?.kind, "success");
  assert.match(banner?.message ?? "", /1 account saved/);
  assert.match(banner?.message ?? "", /Instagram posting is not available yet/i);
});

test("every dedicated-flow error flag maps to a specific honest banner", () => {
  const expected: Record<string, RegExp> = {
    "auth-required": /session/i,
    "auth-mismatch": /sign[- ]in|signin/i,
    "token-failed": /exchange|rejected/i,
    "identity-failed": /account details|read/i,
    "save-failed": /could not be saved/i,
    "authorization-denied": /cancelled|canceled|no, thanks|ready/i,
  };

  for (const [code, pattern] of Object.entries(expected)) {
    const banner = describeConnectResult(new URLSearchParams(`instagram_error=${code}`));
    assert.ok(banner, `banner for ${code}`);
    assert.equal(banner?.kind, "error");
    assert.match(banner?.message ?? "", pattern, `message for ${code}`);
  }

  const fallback = describeConnectResult(new URLSearchParams("instagram_error=brand-new-code"));
  assert.equal(fallback?.kind, "error");
  assert.match(fallback?.message ?? "", /did not complete/i);
});

test("Facebook connect banner path is byte-identical: ?fb=connected + ?ig=connected still means Pages + IG-also-found", () => {
  const banner = describeConnectResult(new URLSearchParams("fb=connected&n=2&ig=connected"));

  assert.equal(banner?.kind, "success");
  assert.match(banner?.message ?? "", /Pages saved/);
  assert.match(banner?.message ?? "", /Instagram/);
});

/* --- source pins: independent flow, same hardening pattern ----------------- */

const startRoute = () => read("src/app/api/auth/instagram/route.ts");
const callbackRoute = () => read("src/app/api/auth/instagram/callback/route.ts");

test("the start route wires origin, session and independent credentials — Facebook untouched", () => {
  const src = startRoute();

  assert.ok(src.includes("evaluateOrigin("), "origin gate present");
  assert.ok(src.includes("resolveUserId(request.headers)"), "session identity resolution");
  assert.ok(src.includes("resolveInstagramStart("), "decision core drives the route");
  assert.ok(
    src.includes("INSTAGRAM_STATE_COOKIE") && src.includes("INSTAGRAM_BINDING_COOKIE"),
    "distinct Instagram cookies, never Facebook's",
  );
  assert.ok(!src.includes("FACEBOOK_APP"), "no Facebook credential is ever read");
});

test("the callback applies the hardened order: rate limit → state → session+binding → credentials → fetch", () => {
  const src = callbackRoute();

  const rateAt = src.indexOf("limiter.check(");
  const stateAt = src.indexOf("oauthStatesMatch(");
  const sessionAt = src.indexOf("resolveUserId(");
  const bindingAt = src.indexOf("oauthBindingMatches(");
  const credsAt = src.indexOf("buildInstagramCredentials(");
  const fetchAt = src.indexOf("fetch(INSTAGRAM_TOKEN_URL");

  assert.ok(
    rateAt >= 0 && rateAt < stateAt && stateAt < sessionAt && sessionAt < bindingAt && bindingAt < credsAt && credsAt < fetchAt,
    `hardening order must hold: rate(${rateAt}) < state(${stateAt}) < session(${sessionAt}) < binding(${bindingAt}) < creds(${credsAt}) < fetch(${fetchAt})`,
  );
});

test("the callback mints cookies exactly once per request and clears the state cookie exactly once", () => {
  const src = callbackRoute();

  assert.equal(src.split("clearStateCookie(").length - 1, 2, "definition + single call site");
  assert.ok(src.includes("export async function GET"), "GET is the only entry point");
  assert.ok(src.includes("return clearStateCookie(response);"), "the entry point always clears");

  assert.ok(
    src.includes("oauthStatesMatch("),
    "timing-safe state comparison wired",
  );
  assert.ok(src.includes("oauthBindingMatches("), "binding check wired");
});

test("tokens travel by Authorization header, never by URL; sealing happens before saving", () => {
  const src = callbackRoute();

  assert.ok(
    src.includes("authorization: `Bearer ${userToken}`"),
    "identity fetch authenticates via Bearer header",
  );
  assert.ok(
    !/fields=user_id,username&access_token=|access_token=\$\{/.test(src),
    "no access token in a URL",
  );
  assert.ok(
    src.includes("content-type\": \"application/x-www-form-urlencoded\""),
    "code exchange posts form-urlencoded (client_secret in the body, never a URL)",
  );

  const coreAt = src.indexOf("persistInstagramAccount(");
  const sealWiringAt = src.indexOf("seal: encryptToken");
  const saveWiringAt = src.indexOf("save: saveSocialAccount");

  assert.ok(coreAt > 0, "the persistence core drives the seal-then-save step");
  assert.ok(
    sealWiringAt > coreAt && saveWiringAt > coreAt,
    "seal happens inside the core before saving — production wiring intact",
  );

  // The seal-then-save contract and record shape are pinned behaviorally in
  // tests/instagram-persistence.test.ts — the route delegates to the tested core.
  assert.ok(!src.includes("appsecret_proof"), "Instagram uses no appsecret_proof");
  assert.ok(!src.includes("FACEBOOK_APP"), "no Facebook credential is ever read");
});

test("Facebook routes and the Facebook flow are untouched by the Instagram module", () => {
  for (const file of [
    "src/app/api/auth/facebook/route.ts",
    "src/app/api/auth/facebook/callback/route.ts",
  ]) {
    const src = read(file);
    assert.ok(!src.includes("instagramOAuth"), `${file} does not import the dedicated module`);
    assert.ok(!src.includes("INSTAGRAM_APP_SECRET"), `${file} never names Instagram credentials`);
  }

  const fbStart = read("src/app/api/auth/facebook/route.ts");
  assert.ok(
    fbStart.includes("INSTAGRAM_SCOPES_ENABLED") || fbStart.includes("buildFacebookScopes"),
    "the Facebook flow's Instagram feature flag behaviour is preserved",
  );
});

test("the callback honors OAuth consent-page denials honestly", () => {
  const src = callbackRoute();

  // The dedicated flow short-circuits on ?error= — the user clicked
  // "cancel" — and routes them through the same banner as any other
  // honest failure, instead of a JSON 400 page they cannot render.
  assert.ok(
    src.includes('searchParams.get("error")'),
    "denial is recognized by its own branch",
  );
  assert.ok(
    src.includes('instagram_error: "authorization-denied"'),
    "and maps to a dedicated flag",
  );
});

test("the dedicated flow's cookies are distinct from Facebook's everywhere", () => {
  const start = startRoute();
  const callback = callbackRoute();

  for (const src of [start, callback]) {
    assert.ok(!src.includes("facebook_oauth_state") && !src.includes("facebook_oauth_binding"));
    assert.ok(
      src.includes("INSTAGRAM_STATE_COOKIE") || src.includes("instagram_oauth_state"),
      "the flow uses its own Instagram state cookie",
    );
  }
});

test("callback redirects carry no token and no secret — only status flags", () => {
  const src = callbackRoute();

  assert.ok(src.includes("redirectWithStatus({ instagram: \"connected\" })"));
  assert.ok(src.includes("instagram_error: \"auth-required\""));
  assert.ok(src.includes("instagram_error: \"auth-mismatch\""));
  assert.ok(src.includes("instagram_error: \"token-failed\""));
  assert.ok(src.includes("instagram_error: \"identity-failed\""));
  assert.ok(src.includes("instagram_error: \"save-failed\""));
  assert.ok(src.includes("instagram_error: \"authorization-denied\""));

  const redirectBodies = src.match(/redirectWithStatus\(\{[^}]+\}\)/g) ?? [];
  for (const body of redirectBodies) {
    assert.ok(!/access_token|client_secret|FACEBOOK|code=/.test(body), `redirect carries only flags: ${body}`);
  }
});
