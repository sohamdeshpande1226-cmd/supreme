/**
 * Tests for the OAuth callback's account-saving phase (accountConnect).
 *
 * The contracts under test are the ones the Facebook flow has always
 * honoured, plus the Instagram Phase 1 guarantees:
 *   - with the flag OFF the Facebook save phase is unchanged: same rows,
 *     same skip rules, same failure reasons, and not a single Graph call
 *     for Instagram;
 *   - the Instagram phase runs strictly AFTER every Facebook save and can
 *     never throw, so an Instagram failure cannot prevent or undo
 *     Facebook account saving;
 *   - tokens are sealed before they reach `save`, and no failure path
 *     leaks a token into the result.
 *
 * Run on Node's built-in test runner - I/O is injected, nothing here
 * touches a network, a database or a real token.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  saveConnectedAccounts,
  type SaveConnectedAccountsInput,
} from "../src/lib/social/accountConnect.ts";
import type { GraphFetch } from "../src/lib/social/instagramDiscovery.ts";
import type { SaveSocialAccountInput } from "../src/lib/db/social-accounts.ts";
import { TokenCryptoError } from "../src/lib/social/tokenCrypto.ts";

const EXPIRES = "2026-12-31T00:00:00.000Z";
const IG_ID = "17841405822304914";

const PAGES = [
  { id: "111", name: "Page One", access_token: "fb-token-1" },
  { id: "222", name: "Page Two", access_token: "fb-token-2" },
];

/** Graph-fetch fake: records URLs, answers from a handler (or an Error). */
function recordingFetch(
  handler: (
    url: string,
  ) => { ok?: boolean; status?: number; body?: unknown } | Error,
): { fetchImpl: GraphFetch; urls: string[] } {
  const urls: string[] = [];

  const fetchImpl: GraphFetch = async (url) => {
    urls.push(url);
    const answer = handler(url);

    if (answer instanceof Error) throw answer;

    return {
      ok: answer.ok ?? true,
      status: answer.status ?? 200,
      json: async () => answer.body ?? {},
    };
  };

  return { fetchImpl, urls };
}

function baseInput(
  overrides: Partial<SaveConnectedAccountsInput> = {},
): SaveConnectedAccountsInput {
  return {
    pages: PAGES,
    userId: "test-user",
    tokenExpiresAt: EXPIRES,
    instagramEnabled: false,
    userToken: "user-token-value",
    appsecretProof: "proof-value",
    seal: (plaintext) => `sealed:${plaintext}`,
    save: async (input) => input,
    ...overrides,
  };
}

/* --- Facebook regression (flag OFF must change nothing) ------------------ */

test("flag OFF saves every Facebook Page exactly as before, with no Instagram fetch", async () => {
  const saved: SaveSocialAccountInput[] = [];
  const { fetchImpl, urls } = recordingFetch(() => ({ body: {} }));

  const result = await saveConnectedAccounts(
    baseInput({
      fetchImpl,
      save: async (input) => {
        saved.push(input);
        return input;
      },
    }),
  );

  assert.equal(result.facebookSaved, 2);
  assert.equal(result.facebookFailure, null);
  assert.deepEqual(result.instagram, {
    status: "off",
    saved: 0,
    errorPages: 0,
    malformedPages: 0,
  });

  assert.equal(urls.length, 0, "no Graph call may happen when the flag is off");

  assert.equal(saved.length, 2);
  assert.deepEqual(
    saved.map((row) => ({
      userId: row.userId,
      platform: row.platform,
      platformUserId: row.platformUserId,
      accountName: row.accountName,
      encryptedToken: row.encryptedToken,
      tokenExpiresAt: row.tokenExpiresAt,
    })),
    [
      {
        userId: "test-user",
        platform: "facebook",
        platformUserId: "111",
        accountName: "Page One",
        encryptedToken: "sealed:fb-token-1",
        tokenExpiresAt: EXPIRES,
      },
      {
        userId: "test-user",
        platform: "facebook",
        platformUserId: "222",
        accountName: "Page Two",
        encryptedToken: "sealed:fb-token-2",
        tokenExpiresAt: EXPIRES,
      },
    ],
  );
});

test("Facebook rows with a bad id or token are skipped, valid ones still save", async () => {
  const saved: SaveSocialAccountInput[] = [];

  const result = await saveConnectedAccounts(
    baseInput({
      pages: [
        { id: 111, access_token: "fb-token-1" },
        { id: "222", access_token: "" },
        { id: "333", access_token: 42 },
        { id: "444", name: "Good", access_token: "fb-token-4" },
      ],
      save: async (input) => {
        saved.push(input);
        return input;
      },
    }),
  );

  assert.equal(result.facebookSaved, 1);
  assert.equal(result.facebookFailure, null);
  assert.deepEqual(
    saved.map((row) => row.platformUserId),
    ["444"],
  );
});

test("zero valid Facebook rows report the zero failure, not a silent success", async () => {
  const result = await saveConnectedAccounts(
    baseInput({ pages: [{ id: 111, access_token: "" }] }),
  );

  assert.equal(result.facebookSaved, 0);
  assert.deepEqual(result.facebookFailure, { reason: "zero" });
  assert.equal(result.instagram.status, "off");
});

test("a sealing failure surfaces as the crypto failure with its safe message", async () => {
  const saved: SaveSocialAccountInput[] = [];

  const result = await saveConnectedAccounts(
    baseInput({
      seal: () => {
        throw new TokenCryptoError(
          "TOKEN_ENCRYPTION_KEY is not configured. Add a base64-encoded 32-byte key to .env.local.",
        );
      },
      save: async (input) => {
        saved.push(input);
        return input;
      },
    }),
  );

  assert.equal(result.facebookSaved, 0);
  const failure = result.facebookFailure;
  assert.equal(failure?.reason, "crypto");
  assert.ok(
    failure !== null &&
      failure.reason === "crypto" &&
      failure.message.includes("TOKEN_ENCRYPTION_KEY"),
    "the crypto failure must carry TokenCryptoError's safe message",
  );
  assert.equal(saved.length, 0, "nothing may be saved unsealed");
});

test("a database failure during the Facebook phase maps to the save failure", async () => {
  const result = await saveConnectedAccounts(
    baseInput({
      save: async () => {
        throw new Error("database unavailable");
      },
    }),
  );

  assert.deepEqual(result.facebookFailure, { reason: "save" });
  assert.equal(result.instagram.status, "off");
});

/* --- Instagram phase (flag ON) ------------------------------------------- */

test("flag ON saves Facebook first, then discovers and saves Instagram", async () => {
  const events: string[] = [];
  const saved: SaveSocialAccountInput[] = [];
  const { fetchImpl } = recordingFetch((url) =>
    url.includes("/111/")
      ? { body: { id: "111", instagram_business_account: { id: IG_ID, username: "creator.one" } } }
      : { body: { id: "222" } },
  );

  const result = await saveConnectedAccounts(
    baseInput({
      instagramEnabled: true,
      fetchImpl: async (url, init) => {
        events.push("ig-fetch");
        return fetchImpl(url, init);
      },
      seal: (plaintext) => {
        events.push("seal");
        return `sealed:${plaintext}`;
      },
      save: async (input) => {
        events.push(`save:${input.platform}`);
        saved.push(input);
        return input;
      },
    }),
  );

  assert.equal(result.facebookSaved, 2);
  assert.equal(result.facebookFailure, null);
  assert.equal(result.instagram.status, "connected");
  assert.equal(result.instagram.saved, 1);

  // Every Facebook save happens before the first Instagram request.
  const lastFacebookSave = events.lastIndexOf("save:facebook");
  const firstInstagramFetch = events.indexOf("ig-fetch");
  assert.ok(lastFacebookSave >= 0 && firstInstagramFetch > lastFacebookSave, events.join(","));

  const igRows = saved.filter((row) => row.platform === "instagram");
  assert.equal(igRows.length, 1);
  assert.equal(igRows[0]!.platformUserId, IG_ID);
  assert.equal(igRows[0]!.accountName, "creator.one");
  assert.equal(igRows[0]!.userId, "test-user");
  assert.equal(igRows[0]!.tokenExpiresAt, EXPIRES);
  assert.notEqual(igRows[0]!.encryptedToken, "fb-token-1");
  assert.equal(igRows[0]!.encryptedToken, "sealed:fb-token-1");
});

test("an Instagram failure never prevents Facebook saving", async () => {
  const saved: SaveSocialAccountInput[] = [];
  const { fetchImpl } = recordingFetch(() => ({
    body: { id: "111", instagram_business_account: { id: IG_ID, username: "creator.one" } },
  }));

  // No try/catch here on purpose: the call must return, not throw.
  const result = await saveConnectedAccounts(
    baseInput({
      instagramEnabled: true,
      fetchImpl,
      save: async (input) => {
        if (input.platform === "instagram") {
          throw new Error("database unavailable");
        }
        saved.push(input);
        return input;
      },
    }),
  );

  // The Facebook phase is complete and untouched...
  assert.equal(result.facebookSaved, 2);
  assert.equal(result.facebookFailure, null);
  assert.equal(
    saved.filter((row) => row.platform === "facebook").length,
    2,
    "both Facebook rows must be saved",
  );

  // ...and the Instagram failure is a value, not an exception.
  assert.equal(result.instagram.status, "error");
  assert.equal(result.instagram.saved, 0);
});

test("an Instagram network failure also leaves the Facebook result intact", async () => {
  const { fetchImpl } = recordingFetch(() => new Error("network down"));

  const result = await saveConnectedAccounts(
    baseInput({ instagramEnabled: true, fetchImpl }),
  );

  assert.equal(result.facebookSaved, 2);
  assert.equal(result.facebookFailure, null);
  assert.equal(result.instagram.status, "error");
  assert.equal(result.instagram.errorPages, 2);
});

test("with no linked Instagram account the flag ON flow reports none", async () => {
  const saved: SaveSocialAccountInput[] = [];
  const { fetchImpl } = recordingFetch(() => ({ body: { id: "111" } }));

  const result = await saveConnectedAccounts(
    baseInput({
      instagramEnabled: true,
      fetchImpl,
      save: async (input) => {
        saved.push(input);
        return input;
      },
    }),
  );

  assert.equal(result.facebookSaved, 2);
  assert.equal(result.facebookFailure, null);
  assert.equal(result.instagram.status, "none");
  assert.equal(
    saved.filter((row) => row.platform === "instagram").length,
    0,
    "no Instagram row may be invented",
  );
});

/* --- Task 30R: D3 duplicate Page ids, D4 missing Page name --------------- */

test("D3: duplicate Page ids save once — the count is unique saved Pages", async () => {
  const saved: SaveSocialAccountInput[] = [];

  const result = await saveConnectedAccounts(
    baseInput({
      pages: [
        { id: "111", name: "First", access_token: "fb-token-1" },
        { id: "111", name: "Duplicate", access_token: "fb-token-2" },
        { id: "222", name: "Page Two", access_token: "fb-token-3" },
        { id: "222", name: "Duplicate Two", access_token: "fb-token-4" },
      ],
      save: async (input) => {
        saved.push(input);
        return input;
      },
    }),
  );

  assert.equal(
    result.facebookSaved,
    2,
    "the displayed count must reflect unique successfully saved Pages",
  );
  assert.equal(result.facebookFailure, null);
  assert.equal(saved.length, 2, "one persistence write per unique Page id");

  // First VALID occurrence wins — a duplicate never rewrites the row.
  assert.deepEqual(
    saved.map((row) => row.platformUserId),
    ["111", "222"],
  );
  assert.equal(saved[0]!.accountName, "First");
  assert.equal(saved[0]!.encryptedToken, "sealed:fb-token-1");
  assert.equal(saved[1]!.encryptedToken, "sealed:fb-token-3");
});

test("D3: a duplicate with an invalid token does not shadow a later valid row", async () => {
  const saved: SaveSocialAccountInput[] = [];

  const result = await saveConnectedAccounts(
    baseInput({
      pages: [
        { id: "111", access_token: "" },
        { id: "111", name: "Good", access_token: "fb-token-good" },
      ],
      save: async (input) => {
        saved.push(input);
        return input;
      },
    }),
  );

  assert.equal(result.facebookSaved, 1, "validation runs before dedupe");
  assert.equal(result.facebookFailure, null);
  assert.equal(saved.length, 1);
  assert.equal(saved[0]!.encryptedToken, "sealed:fb-token-good");
  assert.equal(saved[0]!.accountName, "Good");
});

test("D4: a valid Page row with a missing or invalid name saves accountName null", async () => {
  const saved: SaveSocialAccountInput[] = [];

  const result = await saveConnectedAccounts(
    baseInput({
      pages: [
        { id: "333", access_token: "fb-token-3" },
        { id: "444", name: 42, access_token: "fb-token-4" },
        { id: "555", name: "", access_token: "fb-token-5" },
      ],
      save: async (input) => {
        saved.push(input);
        return input;
      },
    }),
  );

  assert.equal(result.facebookSaved, 3, "a bad name never invalidates the row");
  assert.equal(result.facebookFailure, null);
  assert.equal(saved[0]!.accountName, null, "missing name falls back to null");
  assert.equal(saved[1]!.accountName, null, "non-string name falls back to null");
  assert.equal(
    saved[2]!.accountName,
    "",
    "a string name (even empty) is kept verbatim — only non-strings fall back",
  );
  for (const row of saved) {
    assert.equal(row.platform, "facebook");
    assert.ok(row.encryptedToken.startsWith("sealed:"), "still sealed before persistence");
  }
});
