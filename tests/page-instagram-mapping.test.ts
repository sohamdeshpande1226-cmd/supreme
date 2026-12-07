/**
 * Tests for Task 43 — Facebook Page ↔ Instagram Professional Account
 * mapping.
 *
 * Executes entirely against injected fakes (no network, no database, no
 * Meta). The pure core `runPageInstagramMapping` owns the whole
 * session → row → expiry → decrypt → Graph → classification path; the
 * route wiring is additionally pinned by source scans.
 *
 * Focus:
 *   - nothing survives without an explicit BUSINESS/CREATOR account_type —
 *     unknown types are never guessed into "linked";
 *   - expired tokens short-circuit before any Meta call;
 *   - proofs authenticate each page with ITS OWN page token, never the
 *     connect user's token; URLs carry a proof, never the token;
 *   - nothing is saved — mappings are read-only and never overwrite rows;
 *   - pages under one user sweep independently: one broken Page cannot
 *     take down the rest.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  GRAPH_BASE_V25,
  MAPPING_FIELDS,
  buildAppsecretProof,
  parseLinkedAccount,
  runPageInstagramMapping,
  type ConnectedPageRow,
} from "../src/lib/social/pageInstagramMapping.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

const read = (relative: string) =>
  readFileSync(path.join(ROOT, relative), "utf8");

const FUTURE = new Date(Date.now() + 60 * 60 * 1000).toISOString();
const PAST = new Date(Date.now() - 60 * 60 * 1000).toISOString();

const PAGE: ConnectedPageRow = {
  id: "page-account-aaaa",
  platform_user_id: "1122334455667788",
  account_name: "Supreme Test Page",
  access_token: "v1:sealed:sealed-page-token-1",
  token_expires_at: FUTURE,
};

const PAGE_2: ConnectedPageRow = {
  ...PAGE,
  id: "page-account-bbbb",
  platform_user_id: "9988776655443322",
  access_token: "v1:sealed:sealed-page-token-2",
};

const LINKED_PAYLOAD = {
  instagram_business_account: { id: 17841405822304914, username: "creator.ig", account_type: "BUSINESS" },
};

const CREATOR_PAYLOAD = {
  instagram_business_account: { id: 17841405822304915, username: "creator2.ig", account_type: "CREATOR" },
};

const PERSONAL_PAYLOAD = {
  instagram_business_account: { id: 17841405822304916, username: "personal.ig", account_type: "PERSONAL" },
};

const makeFetch =
  (payload: unknown, init: { ok?: boolean; status?: number } = {}) =>
  async (url: string, initReq?: RequestInit): Promise<{
    ok: boolean;
    status: number;
    json(): Promise<unknown>;
  }> => {
    void url;
    void initReq;
    return {
      ok: init.ok ?? true,
      status: init.status ?? 200,
      json: async () => payload,
    };
  };

const DEPS = (
  pages: readonly ConnectedPageRow[],
  fetchImpl?: ReturnType<typeof makeFetch>,
  overrides: Partial<Parameters<typeof runPageInstagramMapping>[0]> = {},
) => ({
  pages,
  decrypt: (sealed: string) => {
    void sealed;
    return "PLAIN_PAGE_TOKEN";
  },
  buildProof: (token: string) => `proof-of:${token}`,
  fetchImpl,
  graphBase: GRAPH_BASE_V25,
  now: new Date(),
  ...overrides,
});

/* --- behaviour: payload parsing and classification -------------------- */

test("a linked BUSINESS account is mapped with its fields intact", async () => {
  const result = await runPageInstagramMapping(DEPS([PAGE], makeFetch(LINKED_PAYLOAD)));

  assert.equal(result.kind, "mapped");
  assert.equal(result.pages.length, 1);
  const entry = result.pages[0];
  assert.equal(entry.status, "linked");
  assert.equal(entry.pageId, PAGE.platform_user_id);
  assert.equal(entry.linked?.instagramAccountId, "17841405822304914");
  assert.equal(entry.linked?.username, "creator.ig");
  assert.equal(entry.linked?.accountType, "BUSINESS");
});

test("a linked CREATOR account is mapped as linked", async () => {
  const result = await runPageInstagramMapping(DEPS([PAGE], makeFetch(CREATOR_PAYLOAD)));

  assert.equal(result.pages[0].status, "linked");
  assert.equal(result.pages[0].linked?.accountType, "CREATOR");
});

test("a linked PERSONAL account is unsupported-type, never 'linked'", async () => {
  const result = await runPageInstagramMapping(DEPS([PAGE], makeFetch(PERSONAL_PAYLOAD)));

  assert.equal(result.pages[0].status, "unsupported-type");
  assert.equal(result.pages[0].linked?.accountType, "PERSONAL");
});

test("an unknown account type is unsupported-type, never professional", async () => {
  const payload = {
    instagram_business_account: { id: 1, username: "x.ig", account_type: "PROFESSIONAL" },
  };
  const result = await runPageInstagramMapping(DEPS([PAGE], makeFetch(payload)));

  assert.equal(result.pages[0].status, "unsupported-type");
});

test("a missing account_type is unsupported-type — never guessed into professional", async () => {
  const payload = {
    instagram_business_account: { id: 17841405822304914, username: "creator.ig" },
  };
  const result = await runPageInstagramMapping(DEPS([PAGE], makeFetch(payload)));

  assert.equal(result.pages[0].status, "unsupported-type");
});

test("a Page with no linked Instagram account reports not-linked (a clean negative)", async () => {
  const result = await runPageInstagramMapping(DEPS([PAGE], makeFetch({})));

  assert.equal(result.pages[0].status, "not-linked");
});

test("no saved Pages yields an honest no-pages result", async () => {
  const result = await runPageInstagramMapping(DEPS([]));

  assert.equal(result.kind, "no-pages");
  assert.equal(result.pages.length, 0);
});

/* --- expired / unreadable / rejected tokens ------------------------------ */

test("an expired stamp short-circuits before any Meta call", async () => {
  let calls = 0;
  const result = await runPageInstagramMapping({
    ...DEPS([{ ...PAGE, token_expires_at: PAST }], makeFetch(LINKED_PAYLOAD)),
    fetchImpl: async () => {
      calls += 1;
      return { ok: true, status: 200, json: async () => LINKED_PAYLOAD };
    },
  });

  assert.equal(result.pages[0].status, "expired-token");
  assert.equal(calls, 0, "Meta is never called for an expired token");
});

test("a missing access token yields unreadable-token", async () => {
  let calls = 0;
  const result = await runPageInstagramMapping({
    ...DEPS([{ ...PAGE, access_token: null }], makeFetch(LINKED_PAYLOAD)),
    fetchImpl: async () => {
      calls += 1;
      return { ok: true, status: 200, json: async () => LINKED_PAYLOAD };
    },
  });

  assert.equal(result.pages[0].status, "unreadable-token");
  assert.equal(calls, 0);
});

test("a decrypt failure yields unreadable-token without calling Meta", async () => {
  let calls = 0;
  const result = await runPageInstagramMapping(
    DEPS([PAGE], makeFetch(LINKED_PAYLOAD), {
      decrypt: () => {
        throw new Error("corrupt sealed blob");
      },
      fetchImpl: async () => {
        calls += 1;
        return { ok: true, status: 200, json: async () => LINKED_PAYLOAD };
      },
    }),
  );

  assert.equal(result.pages[0].status, "unreadable-token");
  assert.equal(calls, 0);
});

test("a 401 and a 403 are token-rejected; code 190 likewise", async () => {
  for (const [status, ok] of [
    [401, false],
    [403, false],
  ] as const) {
    const result = await runPageInstagramMapping(
      DEPS([PAGE], makeFetch({ error: { code: 999 } }, { ok, status })),
    );
    assert.equal(result.pages[0].status, "token-rejected", `status ${status}`);
  }

  const envelope = await runPageInstagramMapping(
    DEPS([PAGE], makeFetch({ error: { code: 190 } }, { ok: false, status: 500 })),
  );
  assert.equal(envelope.pages[0].status, "token-rejected");
});

test("Graph permission errors classify as permission-denied (10, 100, 200)", async () => {
  for (const code of [10, 100, 200]) {
    const result = await runPageInstagramMapping(
      DEPS([PAGE], makeFetch({ error: { code } }, { ok: false, status: 400 })),
    );
    assert.equal(result.pages[0].status, "permission-denied", `code ${code}`);
  }
});

test("other Graph failures classify as failed", async () => {
  const result = await runPageInstagramMapping(
    DEPS([PAGE], makeFetch({ error: { code: 33 } }, { ok: false, status: 500 })),
  );

  assert.equal(result.pages[0].status, "failed");
});

test("a 200 envelope carrying an error classifies as failed", async () => {
  const result = await runPageInstagramMapping(
    DEPS([PAGE], makeFetch({ error: { code: 100, message: "permission denied" } })),
  );

  assert.equal(result.pages[0].status, "failed");
});

test("a malformed payload classifies honestly as malformed-response", async () => {
  const bad = { instagram_business_account: { id: "not-a-number", username: "x" } };
  const result = await runPageInstagramMapping(DEPS([PAGE], makeFetch(bad)));

  assert.equal(result.pages[0].status, "malformed-response");
});

test("a thrown fetch maps to failed without crashing the sweep", async () => {
  const result = await runPageInstagramMapping(
    DEPS([PAGE], undefined, {
      fetchImpl: async () => {
        throw new TypeError("socket hangup");
      },
    }),
  );

  assert.equal(result.pages[0].status, "failed");
});

/* --- sweep: independence across pages, no cross-contamination --------- */

test("multiple pages sweep independently and each licenses its own proof", async () => {
  const proofFor: string[] = [];

  const fetchImpl = async (
    url: string,
    initReq?: RequestInit,
  ): Promise<{ ok: boolean; status: number; json(): Promise<unknown> }> => {
    void initReq;
    const pageMatch = url.match(/\/(\d+)\//);
    proofFor.push(
      new URL(url).searchParams.get("appsecret_proof") ?? "",
    );
    const payload =
      pageMatch?.[1] === "1122334455667788" ? LINKED_PAYLOAD : CREATOR_PAYLOAD;
    void payload;
    return { ok: true, status: 200, json: async () => payload };
  };

  const result = await runPageInstagramMapping(
    DEPS([PAGE, PAGE_2], fetchImpl, {
      decrypt: (sealed: string) => (sealed.includes("sealed-page-token-2") ? "PLAIN-2" : "PLAIN-1"),
      buildProof: (token: string) => `proof:${token}`,
    }),
  );

  assert.equal(result.pages.length, 2);
  assert.equal(result.pages[0].status, "linked");
  assert.equal(result.pages[0].linked?.accountType, "BUSINESS");
  assert.equal(result.pages[1].status, "linked");
  assert.equal(result.pages[1].linked?.accountType, "CREATOR");

  assert.deepEqual(proofFor.sort(), ["proof:PLAIN-1", "proof:PLAIN-2"].sort());
});

test("one broken page does not stop the rest of the sweep", async () => {
  let callCount = 0;

  const result = await runPageInstagramMapping(
    DEPS([{ ...PAGE, token_expires_at: PAST }, PAGE_2], async (url) => {
      callCount += 1;
      void url;
      return { ok: true, status: 200, json: async () => LINKED_PAYLOAD };
    }),
  );

  assert.equal(result.pages[0].status, "expired-token");
  assert.equal(result.pages[1].status, "linked");
  assert.equal(callCount, 1, "only the live page is probed");
});

/* --- proof handling and payload parsing --------------------------------- */

test("the proof authenticates the page's own token, never the user's", () => {
  const proof = buildAppsecretProof("app-secret-value", "page-token-xyz");
  assert.equal(proof.length, 64);
  assert.notEqual(proof, buildAppsecretProof("app-secret-value", "user-token-xyz"));
});

test("parseLinkedAccount accepts only the documented shape", () => {
  for (const garbage of [
    null,
    "object",
    {},
    { instagram_business_account: null },
    { instagram_business_account: "not an object" },
    { instagram_business_account: { id: "not-numeric", username: "ok.ig" } },
    { instagram_business_account: { id: "1".repeat(40), username: "ok.ig" } },
    { instagram_business_account: { id: 123, username: "evil\nname" } },
    { instagram_business_account: { id: 123, username: "a".repeat(31) } },
  ]) {
    assert.equal(parseLinkedAccount(garbage), null, JSON.stringify(garbage));
  }

  assert.deepEqual(parseLinkedAccount({ instagram_business_account: { id: 42, username: "x.ig", account_type: "BUSINESS" } }), {
    id: "42",
    username: "x.ig",
    accountType: "BUSINESS",
  });

  assert.deepEqual(parseLinkedAccount({ instagram_business_account: { id: "1784", username: "x.ig", account_type: "bogus" } }), {
    id: "1784",
    username: "x.ig",
    accountType: null,
  });
});

test("requests pin the exact field set and never place the token in the URL", async () => {
  const seen: string[] = [];

  await runPageInstagramMapping({
    ...DEPS([PAGE], async (url) => {
      seen.push(url);
      return { ok: true, status: 200, json: async () => LINKED_PAYLOAD };
    }),
    buildProof: (token) => buildAppsecretProof("test-secret", token),
  });

  const fields = new URL(seen[0]).searchParams.get("fields");
  assert.equal(fields, MAPPING_FIELDS);
  assert.ok(seen[0].includes("appsecret_proof="), "proof is present");
  assert.ok(!seen[0].includes("PLAIN_PAGE_TOKEN"), "token never rides the URL");
});

test("no outcome serialization carries token material", async () => {
  const outcomes = [
    await runPageInstagramMapping(DEPS([PAGE], makeFetch(LINKED_PAYLOAD))),
    await runPageInstagramMapping(DEPS([{ ...PAGE, token_expires_at: PAST }])),
    await runPageInstagramMapping(DEPS([{ ...PAGE, access_token: null }])),
  ];

  const serialized = JSON.stringify(outcomes);
  assert.ok(!serialized.includes("PLAIN_PAGE_TOKEN"));
  assert.ok(!serialized.includes("v1:sealed:"));
  assert.ok(!serialized.includes("proof-of:"));
});

/* --- source pins: ownership, no saves, no side effects ------------------- */

test("the module never saves rows, never logs, never reads env or Facebook variables", () => {
  const src = read("src/lib/social/pageInstagramMapping.ts");

  assert.ok(!src.includes("saveSocialAccount"), "mapping is read-only by construction");
  assert.ok(!src.includes("INSERT") && !src.includes("UPDATE"), "no SQL writes anywhere");
  assert.ok(!src.includes("console."), "the module never logs");
  assert.ok(!src.includes("FACEBOOK_"), "not a Facebook-vars module — dedicated inputs");
  assert.ok(src.includes("graphBase") && src.includes(GRAPH_BASE_V25), "pinned Graph host/version");
});

test("the route never leaks credentials and scopes rows to the session user", () => {
  const src = read("src/app/api/instagram/mapping/route.ts");

  // Session gate before any DB read.
  assert.ok(src.includes('resolveUserId(request.headers)'), "session is resolved");
  assert.ok(src.includes("status: 401"), "fail-closed 401 before DB work");

  // Ownership: only the session user's own rows are ever read.
  assert.ok(src.includes("getSocialAccounts(userId)"), "row read scoped to the session user");
  assert.ok(src.includes('=== "facebook"'), "only Facebook Page rows are used for mapping");
  assert.ok(!src.includes("searchParams.get(\"userId\")"), "never a client-supplied user id");

  // Credentials never leave the server: the response derives solely
  // from the mapping result, which carries status enums and public
  // identity fields only by construction (pinned by behavioural tests).
  assert.ok(
    src.includes("runPageInstagramMapping("),
    "the route delegates to the tested mapping core",
  );
  assert.ok(
    src.includes('mapping: { status: "mapped", pages: mapping.pages }'),
    "the response is derived from the safe mapping result",
  );
  assert.ok(
    src.includes("buildInstagramCredentials"),
    "independent IG configuration gates the route",
  );
  assert.ok(src.includes("status: 503"), "missing configuration is honestly refused");
});
