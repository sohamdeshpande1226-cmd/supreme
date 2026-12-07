/**
 * Tests for Task 42 — dedicated Instagram Professional account discovery.
 *
 * Executes entirely against injected fakes (no network, no database, no
 * Meta): the pure core `runInstagramDiscovery` owns the whole session ->
 * row -> expiry -> decrypt -> API -> classification path, and the route
 * is additionally pinned by source scans.
 *
 * Focus:
 *   - eligibility is an explicit answer: BUSINESS and CREATOR are
 *     professional, PERSONAL is not, and unknown types are never
 *     guessed into professional;
 *   - expired tokens short-circuit before any Graph call; malformed or
 *     missing fields fail closed — never "professional";
 *   - the whole flow is bound to the session's user id: another user's
 *     row can never be reached;
 *   - no token ever appears in logs, URLs or test output paths.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  discoverInstagramAccount,
  parseAccountPayload,
  parseAccountType,
  runInstagramDiscovery,
  INSTAGRAM_ACCOUNT_FIELDS,
  type ConnectedAccountRow,
} from "../src/lib/social/instagramAccountDiscovery.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

const read = (relative: string) =>
  readFileSync(path.join(ROOT, relative), "utf8");

const FUTURE_EXPIRY = new Date(Date.now() + 60 * 60 * 1000).toISOString();
const PAST_EXPIRY = new Date(Date.now() - 60 * 60 * 1000).toISOString();

const ROW: ConnectedAccountRow = {
  id: "5555-6666",
  platform_user_id: "17841405822304914",
  access_token: "v1:iv:tag:sealed-token",
  token_expires_at: FUTURE_EXPIRY,
};

const BUSINESS_PAYLOAD = {
  user_id: 17841405822304914,
  username: "creator.ig",
  account_type: "BUSINESS",
};

const CREATOR_PAYLOAD = {
  user_id: 17841405822304915,
  username: "creator2_ig",
  account_type: "CREATOR",
};

const makeFetch =
  (payload: unknown, init: { ok?: boolean; status?: number } = {}) =>
  async (url: string): Promise<{
    ok: boolean;
    status: number;
    json(): Promise<unknown>;
  }> => {
    void url;
    return {
      ok: init.ok ?? true,
      status: init.status ?? 200,
      json: async () => payload,
    };
  };

const DEPS = (
  account: ConnectedAccountRow | null,
  fetchImpl?: ReturnType<typeof makeFetch>,
) => ({
  userId: "user-123",
  getConnectedAccount: async () => account,
  decrypt: () => "PLAIN_IG_TOKEN",
  fetchImpl,
  now: new Date(),
});

/* --- behaviour: payload parsing and eligibility --------------------------- */

test("a BUSINESS account is discovered as eligible", async () => {
  const outcome = await discoverInstagramAccount({
    accessToken: "tok",
    fetchImpl: makeFetch(BUSINESS_PAYLOAD),
  });

  assert.equal(outcome.kind, "discovered");
  if (outcome.kind === "discovered") {
    assert.equal(outcome.account.accountType, "BUSINESS");
    assert.equal(outcome.account.professional, true);
    assert.equal(outcome.account.userId, "17841405822304914");
    assert.equal(outcome.account.username, "creator.ig");
  }
});

test("a CREATOR account is discovered as eligible", async () => {
  const outcome = await discoverInstagramAccount({
    accessToken: "tok",
    fetchImpl: makeFetch(CREATOR_PAYLOAD),
  });

  assert.equal(outcome.kind, "discovered");
  if (outcome.kind === "discovered") {
    assert.equal(outcome.account.accountType, "CREATOR");
    assert.equal(outcome.account.professional, true);
  }
});

test("a PERSONAL account is not eligible and is never guessed into one", async () => {
  const outcome = await discoverInstagramAccount({
    accessToken: "tok",
    fetchImpl: makeFetch({ ...BUSINESS_PAYLOAD, account_type: "PERSONAL" }),
  });

  assert.equal(outcome.kind, "discovered");
  if (outcome.kind === "discovered") {
    assert.equal(outcome.account.accountType, "PERSONAL");
    assert.equal(outcome.account.professional, false);
  }
});

test("unknown account types fail closed, never 'professional'", () => {
  for (const value of ["BUSINESSS", "CREATORE", "PRO", "admin", "", null, 42, undefined]) {
    assert.equal(parseAccountType(value), null, `must reject ${String(value)}`);
  }
  assert.equal(parseAccountType("BUSINESS"), "BUSINESS");
  assert.equal(parseAccountType(" personal "), "PERSONAL");
});

test("malformed payloads are rejected outright", () => {
  for (const garbage of [
    null,
    "not an object",
    42,
    {},
    { ...BUSINESS_PAYLOAD, user_id: "not-numeric" },
    { ...BUSINESS_PAYLOAD, user_id: 1, username: "bad name name name!!" },
    { ...BUSINESS_PAYLOAD, username: "" },
    { ...BUSINESS_PAYLOAD, username: "ab".repeat(20) }, // >30 chars
    { ...BUSINESS_PAYLOAD, account_type: "PROFESSIONAL" },
  ]) {
    assert.equal(parseAccountPayload(garbage), null, JSON.stringify(garbage));
  }
});

test("case-insensitive BUSINESS/CREATOR/PERSONAL all parse", () => {
  assert.notEqual(parseAccountType("Business"), null);
  assert.notEqual(parseAccountType("creator"), null);
  assert.notEqual(parseAccountType("Personal"), null);
});

/* --- non-OK responses and Graph errors ---------------------------------- */

test("a 401 for a stored token classifies as expired/invalid", async () => {
  const outcome = await discoverInstagramAccount({
    accessToken: "tok",
    fetchImpl: makeFetch(
      { error: { code: 190, message: "Invalid OAuth access token" } },
      { ok: false, status: 401 },
    ),
  });

  assert.equal(outcome.kind, "token-rejected");
});

test("a 500 with Graph code 190 also classifies as token-rejected", async () => {
  const outcome = await discoverInstagramAccount({
    accessToken: "tok",
    fetchImpl: makeFetch(
      { error: { code: 190 } },
      { ok: false, status: 500 },
    ),
  });

  assert.equal(outcome.kind, "token-rejected");
});

test("other non-OK answers classify as failure with the code retained", async () => {
  const outcome = await discoverInstagramAccount({
    accessToken: "tok",
    fetchImpl: makeFetch(
      { error: { code: 100, message: "permission denied" } },
      { ok: false, status: 400 },
    ),
  });

  assert.equal(outcome.kind, "failed");
  if (outcome.kind === "failed") {
    assert.equal(outcome.status, 400);
    assert.equal(outcome.graphCode, 100);
  }
});

test("a Graph 200 envelope carrying an error classifies as failure", async () => {
  const outcome = await discoverInstagramAccount({
    accessToken: "tok",
    fetchImpl: makeFetch({ error: { code: 33, message: "something" } }),
  });

  assert.equal(outcome.kind, "failed");
  if (outcome.kind === "failed") assert.equal(outcome.graphCode, 33);
});

test("a thrown fetch maps to network-error without throwing", async () => {
  const outcome = await discoverInstagramAccount({
    accessToken: "tok",
    fetchImpl: async () => {
      throw new TypeError("socket hangup");
    },
  });

  assert.equal(outcome.kind, "network-error");
});

/* --- the session-bound decision core --------------------------------------- */

test("an unauthenticated session stops before any work", async () => {
  await assert.rejects(
    runInstagramDiscovery({
      ...DEPS(ROW),
      userId: null,
    } as Parameters<typeof runInstagramDiscovery>[0]),
    TypeError,
  );
});

test("no stored Instagram row yields not-connected", async () => {
  const outcome = await runInstagramDiscovery(DEPS(null));
  assert.equal(outcome.kind, "not-connected");
});

test("an expired stored expiry short-circuits before any network call", async () => {
  let calls = 0;
  const outcome = await runInstagramDiscovery({
    ...DEPS(
      { ...ROW, token_expires_at: PAST_EXPIRY },
      async (url) => {
        calls += 1;
        void url;
        return { ok: true, status: 200, json: async () => BUSINESS_PAYLOAD };
      },
    ),
  });

  assert.equal(outcome.kind, "expired");
  assert.equal(calls, 0, "Meta is never called for an expired token");
});

test("an absent expiry stamp proceeds to the API", async () => {
  const outcome = await runInstagramDiscovery({
    ...DEPS({ ...ROW, token_expires_at: null }, makeFetch(BUSINESS_PAYLOAD)),
  });

  assert.equal(outcome.kind, "eligible");
});

test("a Date-typed expiry in the past also short-circuits", async () => {
  let calls = 0;
  const outcome = await runInstagramDiscovery({
    ...DEPS(
      { ...ROW, token_expires_at: new Date(PAST_EXPIRY) },
      async (url) => {
        calls += 1;
        void url;
        return { ok: true, status: 200, json: async () => BUSINESS_PAYLOAD };
      },
    ),
  });

  assert.equal(outcome.kind, "expired");
  assert.equal(calls, 0);
});

test("a missing stored token yields unreadable-token without touching Meta", async () => {
  let calls = 0;
  const outcome = await runInstagramDiscovery({
    ...DEPS(
      { ...ROW, access_token: null },
      async () => {
        calls += 1;
        return { ok: true, status: 200, json: async () => BUSINESS_PAYLOAD };
      },
    ),
  });

  assert.equal(outcome.kind, "unreadable-token");
  assert.equal(calls, 0);
});

test("a decrypt failure yields unreadable-token without touching Meta", async () => {
  let calls = 0;
  const outcome = await runInstagramDiscovery({
    ...DEPS(ROW, async () => {
      calls += 1;
      return { ok: true, status: 200, json: async () => BUSINESS_PAYLOAD };
    }),
    decrypt: () => {
      throw new Error("corrupt sealed blob");
    },
  });

  assert.equal(outcome.kind, "unreadable-token");
  assert.equal(calls, 0);
});

test("the discovery request uses Authorization, never a token-bearing URL", async () => {
  let seenUrl = "";
  let seenInit: RequestInit | undefined;

  await discoverInstagramAccount({
    accessToken: "PROFILE_TOKEN",
    fetchImpl: async (url, init) => {
      seenUrl = url;
      seenInit = init;
      return { ok: true, status: 200, json: async () => BUSINESS_PAYLOAD };
    },
  });

  assert.equal(
    new URL(seenUrl).searchParams.get("fields"),
    INSTAGRAM_ACCOUNT_FIELDS,
    "the exact field set is requested",
  );
  assert.ok(!seenUrl.includes("PROFILE_TOKEN"), "no token in the URL");
  assert.equal((seenInit?.headers as Record<string, string>).Authorization, "Bearer PROFILE_TOKEN");
});

test("no token material survives any outcome serialization", async () => {
  const outcomes = [
    await runInstagramDiscovery(DEPS(ROW, makeFetch(BUSINESS_PAYLOAD))),
    await runInstagramDiscovery(DEPS({ ...ROW, token_expires_at: PAST_EXPIRY })),
    await runInstagramDiscovery(DEPS(null)),
    await runInstagramDiscovery(DEPS({ ...ROW, access_token: null })),
  ];

  const serialized = JSON.stringify(outcomes);
  assert.ok(!serialized.includes("PLAIN_IG_TOKEN"), "decrypted token never appears");
  assert.ok(!serialized.includes("v1:iv:"), "sealed payload never appears");
  assert.ok(!serialized.includes("sealed-token"), "sealed payload never appears");
});

/* --- source pins: route wiring, ownership, no leaks ---------------- */

test("the route gates configuration, session, rate limit and the dedicated IG app", () => {
  const src = read("src/app/api/instagram/discover/route.ts");

  // Session gate before any DB work.
  assert.ok(src.includes('resolveUserId(request.headers)'), "session is resolved");
  assert.ok(src.includes('status: 401'), "fail-closed 401 present");

  // Credentials = Task 40's independent Instagram builder only.
  assert.ok(src.includes("buildInstagramCredentials(process.env)"), "Instagram credentials are read independently");
  assert.ok(!src.includes("FACEBOOK_APP"), "Facebook credentials are never read");
  assert.ok(src.includes("status: 503"), "missing config yields an honest 503");

  // Rate limiting + origin conventions.
  assert.ok(src.includes("createRateLimiter("), "a dedicated limiter is wired");
  assert.ok(src.includes("evaluateOrigin("), "origin gate is wired");
  assert.ok(src.includes("status: 429"), "rate-limited callers get 429");

  // Ownership: the DB read is scoped to the SESSION's user id only.
  assert.ok(src.includes("getSocialAccounts(userId)"), "row read is scoped to the session user");
  assert.ok(src.includes('=== "instagram"'), "only the dedicated instagram platform row is used");
  assert.ok(!src.includes("searchParams.get(\"userId\")"), "never a client-supplied user id");
});

test("the discovery module never reads Facebook variables, env, or logs token material", () => {
  const src = read("src/lib/social/instagramAccountDiscovery.ts");

  assert.ok(!src.includes("FACEBOOK"), "the module never references Facebook");
  assert.ok(!src.includes("console."), "the module never logs");
  assert.ok(!/access_token=/.test(src), "no token rides a URL anywhere in the module");
  assert.ok(src.includes("authorization: `Bearer ${input.accessToken}`") || src.includes("Bearer"), "identity fetch authenticates via header");
});

test("the route never logs token material and never serializes it to the client", () => {
  const src = read("src/app/api/instagram/discover/route.ts");

  const logCalls = src.match(/console\.(log|warn|error)\([^)]*\)/g) ?? [];
  for (const call of logCalls) {
    // Honest failure wording may contain the word "token"; what must
    // never appear is actual secret material or a carrier of it.
    assert.ok(
      !/Bearer|v1:|EAA|FACEBOOK_|SEALED|access_token\s*=|accessToken/i.test(call),
      `log line carries no token material: ${call}`,
    );
  }

  assert.ok(!src.includes("access_token"), "the response never names the token field");
  assert.ok(!src.includes("process.env.INSTAGRAM_APP_SECRET"), "the secret value is never read into a response");
});
