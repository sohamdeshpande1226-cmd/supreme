/**
 * Tests for Instagram account discovery (Social Scheduler Phase 1:
 * connection only — no Instagram publishing exists anywhere in this phase).
 *
 * These are the contracts that keep the flow honest and safe:
 *   - discovery follows the documented Page -> instagram_business_account
 *     path, authenticates every request with an Authorization: Bearer
 *     header (the token never appears in any URL), carries
 *     appsecret_proof on every request, and returns ids and usernames
 *     only (a token never appears in any result);
 *   - a Page with no linked professional account is a clean miss, while
 *     Graph failures and malformed payloads are counted and never thrown;
 *   - saving seals the token BEFORE the row reaches `save`, and every
 *     failure — fetch, seal or save — folds into an error status instead
 *     of an exception that could take the Facebook connect down.
 *
 * Run on Node's built-in test runner - no framework, no network, no
 * Facebook app: the Graph fetch is injected.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  connectInstagramAccounts,
  discoverInstagramAccounts,
  type GraphFetch,
} from "../src/lib/social/instagramDiscovery.ts";
import type { SaveSocialAccountInput } from "../src/lib/db/social-accounts.ts";

const PROOF = "abc123proof";
const USER_TOKEN = "user-token-value";
const PAGE_TOKEN = "page-token-value";
const IG_ID = "17841405822304914";

/**
 * A Graph-fetch fake that records every URL and answers from a handler.
 * The handler may return an Error to simulate a network failure.
 */
function recordingFetch(
  handler: (
    url: string,
  ) => { ok?: boolean; status?: number; body?: unknown } | Error,
): {
  fetchImpl: GraphFetch;
  urls: string[];
  inits: (RequestInit | undefined)[];
} {
  const urls: string[] = [];
  const inits: (RequestInit | undefined)[] = [];

  const fetchImpl: GraphFetch = async (url, init) => {
    urls.push(url);
    inits.push(init);
    const answer = handler(url);

    if (answer instanceof Error) throw answer;

    return {
      ok: answer.ok ?? true,
      status: answer.status ?? 200,
      json: async () => answer.body ?? {},
    };
  };

  return { fetchImpl, urls, inits };
}

/* --- discovery ----------------------------------------------------------- */

test("discovers a linked Instagram professional account from a Page", async () => {
  const { fetchImpl, urls } = recordingFetch(() => ({
    body: { id: "123", instagram_business_account: { id: IG_ID, username: "creator.one" } },
  }));

  const result = await discoverInstagramAccounts({
    pageIds: ["123"],
    userToken: USER_TOKEN,
    appsecretProof: PROOF,
    fetchImpl,
  });

  assert.deepEqual(result.accounts, [
    { igUserId: IG_ID, username: "creator.one", pageId: "123" },
  ]);
  assert.equal(result.checkedPages, 1);
  assert.equal(result.errorPages, 0);
  assert.equal(result.malformedPages, 0);

  // The request itself: documented field expansion, proof attached.
  assert.equal(urls.length, 1);
  const url = new URL(urls[0]!);
  assert.ok(url.pathname.includes("/123"), url.pathname);
  assert.equal(url.searchParams.get("fields"), "instagram_business_account{id,username}");
  assert.equal(url.searchParams.get("appsecret_proof"), PROOF);
});

test("a Page with no linked Instagram account is a clean miss, not an error", async () => {
  const { fetchImpl } = recordingFetch((url) =>
    url.includes("null-field")
      ? { body: { id: "123", instagram_business_account: null } }
      : { body: { id: "123" } },
  );

  const missing = await discoverInstagramAccounts({
    pageIds: ["123"],
    userToken: USER_TOKEN,
    appsecretProof: PROOF,
    fetchImpl,
  });

  assert.deepEqual(missing.accounts, []);
  assert.equal(missing.checkedPages, 1);
  assert.equal(missing.errorPages, 0);
  assert.equal(missing.malformedPages, 0);

  // Graph may also answer with an explicit null — same clean miss.
  const explicitNull = await discoverInstagramAccounts({
    pageIds: ["null-field"],
    userToken: USER_TOKEN,
    appsecretProof: PROOF,
    fetchImpl,
  });

  assert.deepEqual(explicitNull.accounts, []);
  assert.equal(explicitNull.checkedPages, 1);
  assert.equal(explicitNull.errorPages, 0);
});

test("Graph API failures are counted per page and never throw", async () => {
  const { fetchImpl } = recordingFetch((url) => {
    if (url.includes("/500/")) return { ok: false, status: 500, body: { error: { code: 2 } } };
    if (url.includes("/200/")) return { body: { error: { code: 200, message: "nope" } } };
    return new Error("network down");
  });

  const result = await discoverInstagramAccounts({
    pageIds: ["500", "200", "net"],
    userToken: USER_TOKEN,
    appsecretProof: PROOF,
    fetchImpl,
  });

  assert.deepEqual(result.accounts, []);
  assert.equal(result.errorPages, 3);
  assert.equal(result.checkedPages, 0);
  assert.equal(result.malformedPages, 0);
});

test("malformed account data is rejected and never becomes a candidate", async () => {
  const bodies = [
    { instagram_business_account: { id: "not-numeric" } },
    { instagram_business_account: { id: 17841405822304914 } },
    { instagram_business_account: {} },
    { instagram_business_account: "oops" },
  ];

  for (const body of bodies) {
    const { fetchImpl } = recordingFetch(() => ({ body }));

    const result = await discoverInstagramAccounts({
      pageIds: ["123"],
      userToken: USER_TOKEN,
      appsecretProof: PROOF,
      fetchImpl,
    });

    assert.deepEqual(result.accounts, [], JSON.stringify(body));
    assert.equal(result.malformedPages, 1, JSON.stringify(body));
    assert.equal(result.checkedPages, 0, JSON.stringify(body));
  }
});

test("an unusable username is nulled out while the valid id still saves", async () => {
  const { fetchImpl } = recordingFetch(() => ({
    body: { instagram_business_account: { id: IG_ID, username: "bad user!" } },
  }));

  const result = await discoverInstagramAccounts({
    pageIds: ["123"],
    userToken: USER_TOKEN,
    appsecretProof: PROOF,
    fetchImpl,
  });

  assert.deepEqual(result.accounts, [
    { igUserId: IG_ID, username: null, pageId: "123" },
  ]);
  assert.equal(result.malformedPages, 0);
});

test("every Page request carries appsecret_proof", async () => {
  const { fetchImpl, urls } = recordingFetch(() => ({
    body: { instagram_business_account: { id: IG_ID, username: "creator.one" } },
  }));

  await discoverInstagramAccounts({
    pageIds: ["1", "2", "3"],
    userToken: USER_TOKEN,
    appsecretProof: PROOF,
    fetchImpl,
  });

  assert.equal(urls.length, 3);
  for (const url of urls) {
    assert.equal(new URL(url).searchParams.get("appsecret_proof"), PROOF, url);
  }
});

test("every Page request authenticates with the user token in a header, never the URL (Task 31R/D-IG)", async () => {
  const { fetchImpl, urls, inits } = recordingFetch(() => ({
    body: { instagram_business_account: { id: IG_ID, username: "creator.one" } },
  }));

  await discoverInstagramAccounts({
    pageIds: ["1", "2", "3"],
    userToken: USER_TOKEN,
    appsecretProof: PROOF,
    fetchImpl,
  });

  assert.equal(urls.length, 3);
  assert.equal(inits.length, 3);
  for (let i = 0; i < urls.length; i++) {
    const url = urls[i]!;
    // The token travels ONLY as an Authorization header — without it
    // Graph rejects every request as unauthenticated (the defect D-IG),
    // and with it the reads are valid while the URL stays proof-only.
    const headers = inits[i]!.headers as Record<string, string>;
    assert.equal(headers.Authorization, `Bearer ${USER_TOKEN}`, url);
    const parsed = new URL(url);
    assert.ok(!parsed.searchParams.has("access_token"), "no token in the URL");
    assert.ok(!url.includes(USER_TOKEN), "raw token never appears in the URL");
  }
});

/* --- connect (discovery + seal + save) ----------------------------------- */

function saveSpy(
  sink: SaveSocialAccountInput[],
): (input: SaveSocialAccountInput) => Promise<unknown> {
  return async (input) => {
    sink.push(input);
    return input;
  };
}

const CONNECT_INPUT = {
  pages: [{ id: "123", name: "My Page", access_token: PAGE_TOKEN }],
  userToken: USER_TOKEN,
  appsecretProof: PROOF,
  userId: "test-user",
  tokenExpiresAt: "2026-12-31T00:00:00.000Z",
};

test("a successful discovery saves a sealed Instagram row", async () => {
  const saved: SaveSocialAccountInput[] = [];
  const order: string[] = [];
  const { fetchImpl } = recordingFetch(() => ({
    body: { id: "123", instagram_business_account: { id: IG_ID, username: "creator.one" } },
  }));

  const result = await connectInstagramAccounts({
    ...CONNECT_INPUT,
    fetchImpl,
    seal: (plaintext) => {
      order.push(`seal:${plaintext}`);
      return `sealed:${plaintext}`;
    },
    save: async (input) => {
      order.push(`save:${input.platform}`);
      saved.push(input);
      return input;
    },
  });

  assert.equal(result.status, "connected");
  assert.equal(result.saved, 1);

  assert.equal(saved.length, 1);
  assert.equal(saved[0]!.userId, "test-user");
  assert.equal(saved[0]!.platform, "instagram");
  assert.equal(saved[0]!.platformUserId, IG_ID);
  assert.equal(saved[0]!.accountName, "creator.one");
  assert.equal(saved[0]!.tokenExpiresAt, "2026-12-31T00:00:00.000Z");

  // Sealing happens first, and `save` only ever sees the sealed payload —
  // the plaintext page token never reaches the persister.
  assert.deepEqual(order, [`seal:${PAGE_TOKEN}`, "save:instagram"]);
  assert.notEqual(saved[0]!.encryptedToken, PAGE_TOKEN);
  assert.equal(saved[0]!.encryptedToken, `sealed:${PAGE_TOKEN}`);
});

test("no linked account yields status none with zero saves", async () => {
  const saved: SaveSocialAccountInput[] = [];
  const { fetchImpl } = recordingFetch(() => ({ body: { id: "123" } }));

  const result = await connectInstagramAccounts({
    ...CONNECT_INPUT,
    fetchImpl,
    seal: (plaintext) => `sealed:${plaintext}`,
    save: saveSpy(saved),
  });

  assert.equal(result.status, "none");
  assert.equal(result.saved, 0);
  assert.equal(saved.length, 0);
});

test("a fully failing Graph round yields status error, never a throw", async () => {
  const saved: SaveSocialAccountInput[] = [];
  const { fetchImpl } = recordingFetch(() => new Error("network down"));

  const result = await connectInstagramAccounts({
    ...CONNECT_INPUT,
    fetchImpl,
    seal: (plaintext) => `sealed:${plaintext}`,
    save: saveSpy(saved),
  });

  assert.equal(result.status, "error");
  assert.equal(result.saved, 0);
  assert.equal(result.errorPages, 1);
  assert.equal(saved.length, 0);
});

test("a save failure folds into status error instead of throwing", async () => {
  const { fetchImpl } = recordingFetch(() => ({
    body: { id: "123", instagram_business_account: { id: IG_ID, username: "creator.one" } },
  }));

  const result = await connectInstagramAccounts({
    ...CONNECT_INPUT,
    fetchImpl,
    seal: (plaintext) => `sealed:${plaintext}`,
    save: async () => {
      throw new Error("database unavailable");
    },
  });

  assert.equal(result.status, "error");
  assert.equal(result.saved, 0);
});

test("a sealing failure folds into status error instead of throwing", async () => {
  const saved: SaveSocialAccountInput[] = [];
  const { fetchImpl } = recordingFetch(() => ({
    body: { id: "123", instagram_business_account: { id: IG_ID, username: "creator.one" } },
  }));

  const result = await connectInstagramAccounts({
    ...CONNECT_INPUT,
    fetchImpl,
    seal: () => {
      throw new Error("TOKEN_ENCRYPTION_KEY is not configured");
    },
    save: saveSpy(saved),
  });

  assert.equal(result.status, "error");
  assert.equal(saved.length, 0);
});

test("connectInstagramAccounts never throws, even for a broken fetch", async () => {
  const result = await connectInstagramAccounts({
    ...CONNECT_INPUT,
    fetchImpl: (() => {
      throw new Error("synchronously broken");
    }) as GraphFetch,
    seal: (plaintext) => `sealed:${plaintext}`,
    save: saveSpy([]),
  });

  assert.equal(result.status, "error");
  assert.equal(result.saved, 0);
});
