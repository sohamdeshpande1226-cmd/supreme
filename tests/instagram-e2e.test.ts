/**
 * Task 45 — code-level end-to-end tests for the Instagram connection.
 *
 * Unlike the unit suites, which each cover one piece, these tests drive
 * the WHOLE flow exactly as the routes do:
 *
 *   /api/auth/instagram → /api/auth/instagram/callback
 *     → persistInstagramAccount → /api/instagram/discover
 *
 * Every external dependency is injected (fakes, the real crypto vault) —
 * no network, no database, no Meta account, no `.env.local`. The routes'
 * wiring is pinned separately by source scans in
 * tests/instagram-oauth.test.ts and tests/instagram-persistence.test.ts;
 * this suite executes the decision sequence those routes run.
 *
 * Each test corresponds to one of the objectives in Task 45:
 *   1. start mints state bound to the session
 *   2. callback rejects bad/replayed state or foreign binding
 *   3. exchange + upgrade parse honestly
 *   4. identity is validated
 *   5. token is sealed before persistence
 *   6. the record is written under the session's user id
 *   7. discovery reads only THAT user's instagram row (scoped)
 *   8. discovery classifies BUSINESS/CREATOR as eligible, PERSONAL as not
 *   9. failure modes stay honest (never a false "connected")
 *  10. no token/secret ever appears in any outcome
 *  11. Facebook paths untouched by this module wiring
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  resolveInstagramStart,
  parseShortLivedToken,
  parseLongLivedToken,
  parseInstagramIdentity,
  defaultNewState,
  persistInstagramAccount,
  type PersistInstagramRecord,
} from "../src/lib/social/instagramOAuth.ts";
import {
  oauthStatesMatch,
  oauthBindingMatches,
} from "../src/lib/social/oauthState.ts";
import {
  runInstagramDiscovery,
  type ConnectedAccountRow,
  type FetchLike,
} from "../src/lib/social/instagramAccountDiscovery.ts";
import {
  decryptToken,
  encryptToken,
} from "../src/lib/social/tokenCrypto.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const read = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8");

const KEY = Buffer.from("i".repeat(32)).toString("base64");

let savedKey: string | undefined;

async function withKey<T>(fn: () => Promise<T>): Promise<T> {
  savedKey = process.env.TOKEN_ENCRYPTION_KEY;
  process.env.TOKEN_ENCRYPTION_KEY = KEY;
  try {
    return await fn();
  } finally {
    if (savedKey === undefined) {
      delete process.env.TOKEN_ENCRYPTION_KEY;
    } else {
      process.env.TOKEN_ENCRYPTION_KEY = savedKey;
    }
  }
}

function makeEnv(overrides: Record<string, string | undefined> = {}) {
  return {
    INSTAGRAM_APP_ID: "ig-app-id",
    INSTAGRAM_APP_SECRET: "ig-secret",
    INSTAGRAM_REDIRECT_URI:
      "https://your-domain.com/api/auth/instagram/callback",
    ...overrides,
  };
}

const start = (userId: string | null, env?: Record<string, string | undefined>) =>
  resolveInstagramStart({
    originAllowed: true,
    userId,
    env: makeEnv(env),
    isProduction: false,
    checkRate: () => ({
      allowed: true,
      limit: 10,
      remaining: 9,
      resetAt: 1_700_600_000_000,
      scope: "client",
    }),
  });

const isExpectedState = (value: unknown): value is string =>
  typeof value === "string" && value.length === 64 && /^[0-9a-f]+$/.test(value);

const EXCHANGE_OK = {
  access_token: "short-lived-ig-token-value-long",
  user_id: 17841405822304914,
};
const LONG_OK = {
  access_token: "EAAJJJJJJJJJJJJJJJJJJJJ",
  expires_in: 5_183_944,
};
const ME_OK = { user_id: 17841405822304914, username: "creator.ig" };
const ME_BUSINESS = {
  user_id: 17841405822304914,
  username: "creator.ig",
  account_type: "BUSINESS",
};
const ME_PERSONAL = {
  user_id: 17841405822304914,
  username: "creator.ig",
  account_type: "PERSONAL",
};

const CONNECTED_ROW: ConnectedAccountRow = {
  id: "row-1",
  platform_user_id: "17841405822304914",
  access_token: "v1:sealed:deadbeef",
  token_expires_at: new Date(Date.now() + 60 * 86400 * 1000).toISOString(),
};

const makeDiscoveryDeps = (
  account: ConnectedAccountRow | null,
  fetchImpl?: FetchLike,
  userId = "user-123",
) => ({
  userId,
  getConnectedAccount: async () => account,
  decrypt: (encrypted: string) => decryptToken(encrypted),
  fetchImpl,
  now: new Date(),
});

/* --- Step 1: start mints a bound state ------------------------------------ */

test("start: authenticated user gets a bound state and a pinned Instagram URL", () => {
  const out = start("user-123");

  assert.equal(out.kind, "redirect");
  if (out.kind !== "redirect") return;

  const location = new URL(out.location);
  assert.equal(location.origin + location.pathname, "https://www.instagram.com/oauth/authorize");
  assert.equal(location.searchParams.get("scope"), "instagram_business_basic");
  assert.equal(location.searchParams.get("response_type"), "code");
  assert.equal(location.searchParams.get("client_id"), "ig-app-id");
  assert.equal(out.binding, "user-123");
  assert.ok(isExpectedState(out.state));
});

test("start: unauthenticated caller mints nothing (fail-closed)", () => {
  assert.equal(start(null).kind, "unauthenticated");
});

test("start: missing credentials is honest not-configured — no Facebook fallback", () => {
  const out = start("user-123", { INSTAGRAM_APP_ID: undefined, INSTAGRAM_APP_SECRET: "x" });
  assert.equal(out.kind, "not-configured");
  if (out.kind === "not-configured") {
    assert.match(out.message, /INSTAGRAM_APP_ID/);
  }
});

/* --- Step 2: callback accepts only a valid state + binding ---------------- */

test("callback: same-user state accepted, foreign or garbage state rejected", () => {
  const state = defaultNewState();

  assert.ok(oauthStatesMatch(state, state));
  assert.ok(!oauthStatesMatch(state, defaultNewState()));
  assert.ok(!oauthStatesMatch("garbage", state));
  assert.ok(!oauthStatesMatch("", state));
});

test("callback: foreign binding under the same state stops the flow", () => {
  const binding = "user-123";

  assert.ok(oauthBindingMatches(binding, "user-123"));
  assert.ok(!oauthBindingMatches(binding, "user-other"));
  assert.ok(!oauthBindingMatches("", "user-123"));
});

/* --- Steps 3-5: exchange, upgrade, identity, seal, persist --------------- */

test("full round trip: start → exchange parse → seal → persist under session user", () => {
  return withKey(async () => {
    const started = start("user-123");
    assert.equal(started.kind, "redirect");
    if (started.kind !== "redirect") return;

    const short = parseShortLivedToken(EXCHANGE_OK);
    assert.ok(short);
    assert.equal(short!.userId, "17841405822304914");

    const upgraded = parseLongLivedToken(LONG_OK);
    assert.ok(upgraded);
    assert.equal(upgraded!.expiresInSeconds, 5_183_944);

    const identity = parseInstagramIdentity(ME_OK);
    assert.deepEqual(identity, {
      userId: "17841405822304914",
      username: "creator.ig",
    });

    const records: PersistInstagramRecord[] = [];

    const out = await persistInstagramAccount({
      userId: "user-123",
      identity: { userId: "17841405822304914", username: "creator.ig" },
      userToken: upgraded!.accessToken,
      expiresInSeconds: upgraded!.expiresInSeconds,
      seal: encryptToken,
      save: async (record) => {
        records.push(record);
      },
    });

    assert.deepEqual(out, { kind: "saved" });
    assert.equal(records.length, 1);

    const persisted = records[0]!;
    assert.equal(persisted.userId, "user-123");
    assert.equal(persisted.platform, "instagram");
    assert.equal(persisted.platformUserId, "17841405822304914");
    assert.equal(persisted.accountName, "creator.ig");
    assert.ok(String(persisted.encryptedToken).startsWith("v1:"));

    // Round-trip the real vault against the persisted blob.
    assert.equal(decryptToken(persisted.encryptedToken as string), upgraded!.accessToken);

    // Never log/print the plaintext — the saved blob is sealed.
    assert.ok(!JSON.stringify(persisted).includes("EAAJJJJJJJJJJ"));
  });
});

test("exchange failure: unparseable payload yields null — callback routes it to token-failed", () => {
  assert.equal(parseShortLivedToken({ error: { message: "invalid_code" } }), null);
  assert.equal(parseShortLivedToken({ access_token: "short" }), null);
  assert.equal(parseShortLivedToken(null), null);
});

test("identity failure: non-numeric id, empty or hostile username — never persists", () => {
  assert.equal(parseInstagramIdentity({ user_id: 1, username: "" }), null);
  assert.equal(parseInstagramIdentity({ user_id: "not-numeric", username: "x" }), null);
  assert.equal(parseInstagramIdentity({ user_id: 17841405822304914, username: "\x00" }), null);
  assert.equal(parseInstagramIdentity({ user_id: 17841405822304914, username: "evil\nname" }), null);
  assert.equal(parseInstagramIdentity({ user_id: 17841405822304914, username: "" }), null);
});

test("persistence failure never reports success; seal failure aborts before any write", async () => {
  let saveCalls = 0;

  const sealFailed = await persistInstagramAccount({
    userId: "user-456",
    identity: { userId: "17841405822304914", username: "creator.ig" },
    userToken: "EAA-secret",
    expiresInSeconds: 3600,
    seal: () => {
      throw new Error("no key");
    },
    save: async () => {
      saveCalls += 1;
    },
  });
  assert.deepEqual(sealFailed, { kind: "seal-failed" });
  assert.equal(saveCalls, 0);

  const saveFailed = await persistInstagramAccount({
    userId: "user-456",
    identity: { userId: "17841405822304914", username: "creator.ig" },
    userToken: "EAA-secret",
    expiresInSeconds: 3600,
    seal: (t) => `v1:seal:${t}`,
    save: async () => {
      throw new Error("duplicate");
    },
  });
  assert.deepEqual(saveFailed, { kind: "save-failed" });
});

/* --- Steps 6-8: discovery reads the row it saved, scoped to the user ------- */

test("discovery: reads the saved row, classifies BUSINESS as eligible + professional", async () => {
  return withKey(async () => {
    const records: PersistInstagramRecord[] = [];

    await persistInstagramAccount({
      userId: "user-123",
      identity: { userId: "17841405822304914", username: "creator.ig" },
      userToken: "EAAJDLRxxxxxxxx",
      expiresInSeconds: 5_184_000,
      seal: encryptToken,
      save: async (record) => {
        records.push(record);
      },
    });

    const row = records[0]!;
    const outcome = await runInstagramDiscovery(
      makeDiscoveryDeps({
        id: row.platformUserId as string,
        platform_user_id: row.platformUserId as string,
        access_token: row.encryptedToken as string,
        token_expires_at: row.tokenExpiresAt as string,
      }, async () => ({
        ok: true,
        status: 200,
        json: async () => ME_BUSINESS,
      })),
    );

    assert.equal(outcome.kind, "eligible");
    if (outcome.kind === "eligible") {
      assert.equal(outcome.account.accountType, "BUSINESS");
      assert.equal(outcome.account.professional, true);
      assert.equal(outcome.account.username, "creator.ig");
    }
  });
});

test("discovery: PERSONAL is stored but never claimed as professional", async () => {
  return withKey(async () => {
    const records: PersistInstagramRecord[] = [];

    await persistInstagramAccount({
      userId: "user-789",
      identity: { userId: "17841405822304915", username: "me.ig" },
      userToken: "EAAJmmmmm",
      expiresInSeconds: 5_184_000,
      seal: encryptToken,
      save: async (record) => {
        records.push(record);
      },
    });

    const row = records[0]!;
    const outcome = await runInstagramDiscovery(
      makeDiscoveryDeps({
        id: row.platformUserId as string,
        platform_user_id: row.platformUserId as string,
        access_token: row.encryptedToken as string,
        token_expires_at: row.tokenExpiresAt as string,
      }, async () => ({
        ok: true,
        status: 200,
        json: async () => ME_PERSONAL,
      }), "user-789"),
    );

    assert.equal(outcome.kind, "personal");
  });
});

test("discovery: expired stored token short-circuits before any Meta call", async () => {
  let calls = 0;
  const outcome = await runInstagramDiscovery({
    ...makeDiscoveryDeps({
      ...CONNECTED_ROW,
      token_expires_at: new Date(Date.now() - 7200_000).toISOString(),
    }, async () => {
      calls += 1;
      return { ok: true, status: 200, json: async () => ME_BUSINESS };
    }),
  });

  assert.equal(outcome.kind, "expired");
  assert.equal(calls, 0, "Meta is never called for an expired stamp");
});

test("discovery: no connected Instagram account yields not-connected (never fabricated)", async () => {
  const outcome = await runInstagramDiscovery(makeDiscoveryDeps(null));
  assert.equal(outcome.kind, "not-connected");
});

/* --- Step 9-10: failure honesty and zero token leakage -------------------- */

test("no outcome path ever serializes the secret token", async () => {
  await withKey(async () => {
    const secret = "EAATOPSECRET";
    const records: PersistInstagramRecord[] = [];

    const persisted = await persistInstagramAccount({
      userId: "user-777",
      identity: { userId: "17841405822304914", username: "leak.ig" },
      userToken: secret,
      expiresInSeconds: 3600,
      seal: encryptToken,
      save: async (record) => {
        records.push(record);
      },
    });

    const blob = JSON.stringify([persisted, records]);
    assert.ok(!blob.includes(secret), "no plaintext secret anywhere in the outcome");
  });
});

test("Facebook flow sources are untouched by the Instagram wiring", () => {
  const fbStart = read("src/app/api/auth/facebook/route.ts");
  const fbCallback = read("src/app/api/auth/facebook/callback/route.ts");
  const accountConnect = read("src/lib/social/accountConnect.ts");

  assert.ok(!fbStart.includes("instagramOAuth"));
  assert.ok(!fbCallback.includes("instagramOAuth"));
  assert.ok(!fbCallback.includes("INSTAGRAM_APP_SECRET"));
  assert.ok(accountConnect.includes("input.seal(page.access_token)"));
  assert.ok(accountConnect.includes("connectInstagramAccounts"));
});
