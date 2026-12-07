/**
 * Tests for Task 30R (D5): the best-effort long-lived token upgrade.
 *
 * The upgrade was extracted from the callback so BOTH outcomes the route
 * depends on are behaviourally pinned:
 *
 *   - SUCCESS adopts the long-lived token with the Graph-provided expiry
 *     (or the documented ~60-day fallback when the API omits expires_in);
 *   - ANY failure — non-2xx, unreadable/throwing transport, missing or
 *     non-string token — returns the caller's short-lived token AND its
 *     real expiry untouched: a failed upgrade must never silently extend
 *     (or shorten) the short-lived token's honest lifetime.
 *
 * The request shape is also pinned to the original inline code:
 * GET {graphBase}/oauth/access_token with grant_type=fb_exchange_token,
 * client_id, client_secret and fb_exchange_token. I/O is injected —
 * no network, no app, no real token.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  LONG_LIVED_FALLBACK_SECONDS,
  upgradeToLongLivedToken,
} from "../src/lib/social/tokenUpgrade.ts";
import type { GraphFetch } from "../src/lib/social/instagramDiscovery.ts";

const GRAPH_BASE = "https://graph.facebook.com/v25.0";
const SHORT_TOKEN = "short-lived-token";
const SHORT_EXPIRY = 3600;
const LONG_TOKEN = "long-lived-token";

function baseInput(
  overrides: Partial<Parameters<typeof upgradeToLongLivedToken>[0]> = {},
) {
  return {
    userToken: SHORT_TOKEN,
    expiresInSeconds: SHORT_EXPIRY,
    appId: "app-id-123",
    appSecret: "app-secret-xyz",
    graphBase: GRAPH_BASE,
    ...overrides,
  };
}

function oneShotFetch(answer: {
  body?: unknown;
  ok?: boolean;
  status?: number;
}): { fetchImpl: GraphFetch; calls: string[] } {
  const calls: string[] = [];

  const fetchImpl: GraphFetch = async (url) => {
    calls.push(url);

    return {
      ok: answer.ok ?? true,
      status: answer.status ?? 200,
      json: async () => answer.body ?? {},
    };
  };

  return { fetchImpl, calls };
}

/* --- Success -------------------------------------------------------------- */

test("success adopts the long-lived token with Graph's real expiry", async () => {
  const { fetchImpl, calls } = oneShotFetch({
    body: { access_token: LONG_TOKEN, expires_in: 5_184_000 },
  });

  const result = await upgradeToLongLivedToken(baseInput({ fetchImpl }));

  assert.deepEqual(result, {
    userToken: LONG_TOKEN,
    expiresInSeconds: 5_184_000,
  });

  assert.equal(calls.length, 1);
  const url = new URL(calls[0]!);
  assert.equal(url.origin, "https://graph.facebook.com");
  assert.equal(url.pathname, "/v25.0/oauth/access_token", "same Graph version as the flow");
  assert.equal(url.searchParams.get("grant_type"), "fb_exchange_token");
  assert.equal(url.searchParams.get("client_id"), "app-id-123");
  assert.equal(url.searchParams.get("client_secret"), "app-secret-xyz");
  assert.equal(url.searchParams.get("fb_exchange_token"), SHORT_TOKEN);
});

test("success without expires_in uses the documented 60-day fallback", async () => {
  const { fetchImpl } = oneShotFetch({ body: { access_token: LONG_TOKEN } });

  const result = await upgradeToLongLivedToken(baseInput({ fetchImpl }));

  assert.equal(result.userToken, LONG_TOKEN);
  assert.equal(result.expiresInSeconds, LONG_LIVED_FALLBACK_SECONDS);
  assert.equal(LONG_LIVED_FALLBACK_SECONDS, 60 * 60 * 24 * 60, "Meta's ~60-day lifetime");
});

test("a successful swap with a non-numeric expires_in still records a real lifetime", async () => {
  const { fetchImpl } = oneShotFetch({
    body: { access_token: LONG_TOKEN, expires_in: "soon" },
  });

  const result = await upgradeToLongLivedToken(baseInput({ fetchImpl }));

  assert.equal(result.userToken, LONG_TOKEN);
  assert.equal(
    result.expiresInSeconds,
    LONG_LIVED_FALLBACK_SECONDS,
    "never a NaN or the stale short-lived value after a real swap",
  );
});

/* --- Failure keeps the short-lived token and ITS expiry ------------------- */

test("a non-2xx answer keeps the short-lived token and its real expiry", async () => {
  const { fetchImpl } = oneShotFetch({
    body: { error: { code: 190, message: "bad token" } },
    ok: false,
    status: 400,
  });

  const result = await upgradeToLongLivedToken(baseInput({ fetchImpl }));

  assert.deepEqual(result, {
    userToken: SHORT_TOKEN,
    expiresInSeconds: SHORT_EXPIRY,
  });
});

test("a transport failure keeps the short-lived token and its real expiry", async () => {
  const fetchImpl: GraphFetch = async () => {
    throw new Error("ECONNRESET");
  };

  const result = await upgradeToLongLivedToken(baseInput({ fetchImpl }));

  assert.deepEqual(result, {
    userToken: SHORT_TOKEN,
    expiresInSeconds: SHORT_EXPIRY,
  });
});

test("an ok answer with no usable access_token keeps the input untouched", async () => {
  const bodies: unknown[] = [
    {},
    { access_token: "" },
    { access_token: 42 },
    { access_token: null },
    "not-an-object",
  ];

  for (const body of bodies) {
    const { fetchImpl } = oneShotFetch({ body });

    const result = await upgradeToLongLivedToken(baseInput({ fetchImpl }));

    assert.deepEqual(
      result,
      { userToken: SHORT_TOKEN, expiresInSeconds: SHORT_EXPIRY },
      JSON.stringify(body),
    );
  }
});

test("a failed upgrade never changes the expiry — not even when Graph sends one", async () => {
  // Graph answered, but not successfully: the (bogus) expires_in on an
  // error body must not leak into the caller's state.
  const { fetchImpl } = oneShotFetch({
    body: { error: { code: 1, message: "nope" }, expires_in: 999_999 },
    ok: false,
    status: 500,
  });

  const result = await upgradeToLongLivedToken(baseInput({ fetchImpl }));

  assert.equal(result.userToken, SHORT_TOKEN);
  assert.equal(result.expiresInSeconds, SHORT_EXPIRY, "the real short-lived expiry stands");
});
