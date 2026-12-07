/**
 * Tests for Task 30R (D1 + D2): safe, paginated Facebook Page discovery.
 *
 * D1 — pagination safety, each rule behavioural:
 *   - requests are built ONLY from the pinned Graph host + /vX.Y version
 *     (a non-Graph or unversioned base is refused before any fetch);
 *   - the response's own `paging.next` — which may point at any host and
 *     carries token material in Graph's real shape — is used ONLY as a
 *     boolean "there is more" and is never fetched;
 *   - continuation uses only the `after` cursor, round-tripped through
 *     URLSearchParams so a hostile cursor cannot inject host or query;
 *   - a repeated cursor (loop) and MAX_DISCOVERY_PAGES (cap) both stop
 *     the walk, and every stop after page 1 reports `partial` — never a
 *     silent "complete";
 *   - every request carries appsecret_proof and authenticates via an
 *     Authorization header — no token ever appears in any URL;
 *   - a failed follow-up page keeps the rows already collected (partial)
 *     instead of discarding them or pretending completeness.
 *
 * D2 — HTTP 200 with a Graph error object is a DISCOVERY FAILURE
 * (kind "failed"), and the callback maps that to its visible
 * fb_error=pages-unavailable exit (source-pinned below).
 *
 * I/O is injected: nothing here touches a network, a Facebook app or a
 * real token.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  fetchFacebookPages,
  MAX_DISCOVERY_PAGES,
  type PageDiscoveryResult,
} from "../src/lib/social/pageDiscovery.ts";
import type { GraphFetch, GraphPageRow } from "../src/lib/social/instagramDiscovery.ts";

const GRAPH_BASE = "https://graph.facebook.com/v25.0";
const TOKEN = "SHORT_LIVED_USER_TOKEN";
const PROOF = "hmac-proof-hex";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const ROUTE = readFileSync(
  path.join(ROOT, "src", "app", "api", "auth", "facebook", "callback", "route.ts"),
  "utf8",
);

interface RecordedCall {
  url: string;
  init?: RequestInit;
}

type Answer = { body: unknown; ok?: boolean; status?: number } | Error;

/** Sequential Graph fake: answers in order, records every call's URL + init. */
function queueFetch(answers: Answer[]): {
  fetchImpl: GraphFetch;
  calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  let index = 0;

  const fetchImpl: GraphFetch = async (url, init) => {
    calls.push({ url, init });
    const answer = answers[index++];

    if (answer === undefined) {
      throw new Error(`unexpected Graph fetch #${index} (test queue exhausted)`);
    }
    if (answer instanceof Error) throw answer;

    return {
      ok: answer.ok ?? true,
      status: answer.status ?? 200,
      json: async () => answer.body,
    };
  };

  return { fetchImpl, calls };
}

const ROW_ONE = { id: "111", name: "One", access_token: "page-token-1" };
const ROW_TWO = { id: "222", name: "Two", access_token: "page-token-2" };

/** A "more results exist" first page — with a hostile next URL attached. */
const PAGE_ONE_WITH_MORE = {
  data: [ROW_ONE],
  paging: {
    cursors: { before: "BEFORE1", after: "CUR1" },
    next: "https://evil.example/steal?access_token=LEAKED_TOKEN_VALUE",
  },
};

const PAGE_TWO_FINAL = { data: [ROW_TWO] };

function baseUrl(url: string): URL {
  return new URL(url);
}

/** Narrows a result to its ok branch, failing loudly on any other kind. */
function expectOk(
  result: PageDiscoveryResult,
): { pages: GraphPageRow[]; pagination: "complete" | "partial" } {
  if (result.kind !== "ok") {
    assert.fail(`expected an ok discovery, got ${result.kind}`);
  }

  return { pages: result.pages, pagination: result.pagination };
}

/* --- Request shape: pinned host, proof, Bearer auth, no token in URLs ---- */

test("a single response completes the walk with a pinned-host, token-free URL", async () => {
  const { fetchImpl, calls } = queueFetch([{ body: { data: [ROW_ONE] } }]);

  const result = await fetchFacebookPages({
    userToken: TOKEN,
    appsecretProof: PROOF,
    graphBase: GRAPH_BASE,
    fetchImpl,
  });

  assert.deepEqual(result, {
    kind: "ok",
    pages: [ROW_ONE],
    pagination: "complete",
  });
  assert.equal(calls.length, 1);

  const url = baseUrl(calls[0]!.url);
  assert.equal(url.origin, "https://graph.facebook.com");
  assert.equal(url.pathname, "/v25.0/me/accounts", "Graph version stays pinned");
  assert.equal(url.searchParams.get("fields"), "id,name,access_token");
  assert.equal(url.searchParams.get("appsecret_proof"), PROOF, "proof on every request");
  assert.equal(url.searchParams.get("after"), null, "no cursor on page 1");
  assert.ok(!url.searchParams.has("access_token"), "the token is never a URL parameter");
  assert.ok(!calls[0]!.url.includes(TOKEN), "the token never appears in the URL");

  const headers = calls[0]!.init?.headers as Record<string, string>;
  assert.equal(headers.Authorization, `Bearer ${TOKEN}`, "auth rides a header, not the URL");
});

test("D1: only the after cursor is followed — the response's next URL (foreign host + token) is never fetched", async () => {
  const { fetchImpl, calls } = queueFetch([
    { body: PAGE_ONE_WITH_MORE },
    { body: PAGE_TWO_FINAL },
  ]);

  const result = await fetchFacebookPages({
    userToken: TOKEN,
    appsecretProof: PROOF,
    graphBase: GRAPH_BASE,
    fetchImpl,
  });

  assert.deepEqual(result, {
    kind: "ok",
    pages: [ROW_ONE, ROW_TWO],
    pagination: "complete",
  });
  assert.equal(calls.length, 2, "exactly one follow-up fetch");

  for (const call of calls) {
    const url = baseUrl(call.url);
    assert.equal(url.origin, "https://graph.facebook.com", call.url);
    assert.equal(url.pathname, "/v25.0/me/accounts", call.url);
    assert.ok(!call.url.includes("evil.example"), "the hostile next host is never fetched");
    assert.ok(!call.url.includes("LEAKED_TOKEN_VALUE"), "next-embedded token never used");

    const headers = call.init?.headers as Record<string, string>;
    assert.equal(headers.Authorization, `Bearer ${TOKEN}`);
    assert.equal(url.searchParams.get("appsecret_proof"), PROOF);
    assert.ok(!url.searchParams.has("access_token"));
  }

  assert.equal(
    baseUrl(calls[1]!.url).searchParams.get("after"),
    "CUR1",
    "continuation is driven only by the cursor",
  );
});

test("D1: a hostile cursor round-trips as data — no host or query injection", async () => {
  const hostile = 'a&b=c+d/e?f#g"h';
  const { fetchImpl, calls } = queueFetch([
    {
      body: {
        data: [ROW_ONE],
        paging: { cursors: { after: hostile }, next: "https://graph.facebook.com/v25.0/me/accounts?more" },
      },
    },
    { body: PAGE_TWO_FINAL },
  ]);

  const result = await fetchFacebookPages({
    userToken: TOKEN,
    appsecretProof: PROOF,
    graphBase: GRAPH_BASE,
    fetchImpl,
  });

  assert.equal(result.kind, "ok");
  assert.equal(calls.length, 2);

  const url = baseUrl(calls[1]!.url);
  assert.equal(url.origin, "https://graph.facebook.com", "cursor cannot move the host");
  assert.equal(url.pathname, "/v25.0/me/accounts", "cursor cannot move the path");
  assert.equal(
    url.searchParams.get("after"),
    hostile,
    "the cursor survives URL encoding intact as one parameter",
  );
  assert.equal(url.searchParams.get("appsecret_proof"), PROOF, "proof still present");
});

/* --- Loop protection and the page cap ------------------------------------ */

test("D1: a repeated cursor stops the walk (loop protection)", async () => {
  const { fetchImpl, calls } = queueFetch([
    { body: PAGE_ONE_WITH_MORE },
    {
      body: {
        data: [ROW_TWO],
        paging: { cursors: { after: "CUR1" }, next: "https://graph.facebook.com/v25.0/me/accounts?again" },
      },
    },
  ]);

  const result = await fetchFacebookPages({
    userToken: TOKEN,
    appsecretProof: PROOF,
    graphBase: GRAPH_BASE,
    fetchImpl,
  });

  assert.equal(calls.length, 2, "the already-seen cursor is never followed again");
  const loopOk = expectOk(result);
  assert.equal(loopOk.pagination, "partial", "an unfinished walk is never 'complete'");
  assert.deepEqual(loopOk.pages, [ROW_ONE, ROW_TWO]);
});

test("D1: the page cap bounds the walk even with endless fresh cursors", async () => {
  const answers: Answer[] = [];

  for (let i = 0; i < MAX_DISCOVERY_PAGES; i += 1) {
    answers.push({
      body: {
        data: [{ id: String(100 + i), name: `Page ${i}`, access_token: `pt-${i}` }],
        paging: {
          cursors: { after: `fresh-cursor-${i}` },
          next: "https://graph.facebook.com/v25.0/me/accounts?more",
        },
      },
    });
  }

  const { fetchImpl, calls } = queueFetch(answers);

  const result = await fetchFacebookPages({
    userToken: TOKEN,
    appsecretProof: PROOF,
    graphBase: GRAPH_BASE,
    fetchImpl,
  });

  assert.equal(
    calls.length,
    MAX_DISCOVERY_PAGES,
    "never fetch more than the cap, whatever the endpoint claims",
  );
  const capOk = expectOk(result);
  assert.equal(capOk.pagination, "partial", "hitting the cap is an incomplete discovery");
  assert.equal(capOk.pages.length, MAX_DISCOVERY_PAGES, "rows found so far are kept");
});

test("D1: next promises more but no cursor arrived — stop after one fetch, honestly partial", async () => {
  const { fetchImpl, calls } = queueFetch([
    { body: { data: [ROW_ONE], paging: { next: "https://graph.facebook.com/v25.0/me/accounts?more" } } },
  ]);

  const result = await fetchFacebookPages({
    userToken: TOKEN,
    appsecretProof: PROOF,
    graphBase: GRAPH_BASE,
    fetchImpl,
  });

  assert.equal(calls.length, 1, "an untrusted next URL alone can never drive a request");
  const noCursorOk = expectOk(result);
  assert.equal(noCursorOk.pagination, "partial");
  assert.deepEqual(noCursorOk.pages, [ROW_ONE]);
});

/* --- D2: error envelopes, HTTP statuses, transport failures --------------- */

test("D2: HTTP 200 with a Graph error object is a discovery failure — and the callback exposes it", async () => {
  const { fetchImpl, calls } = queueFetch([
    { body: { error: { code: 200, message: "Permissions error" } }, status: 200, ok: true },
  ]);

  const result = await fetchFacebookPages({
    userToken: TOKEN,
    appsecretProof: PROOF,
    graphBase: GRAPH_BASE,
    fetchImpl,
  });

  assert.deepEqual(
    result,
    { kind: "failed", status: 200, graphCode: 200 },
    "a 200 error envelope is a failure, never an empty success",
  );
  assert.equal(calls.length, 1);

  // The route maps this failure to its visible pages-unavailable exit
  // (the exact marker count is pinned by oauth-callback-cookie.test.ts).
  assert.ok(ROUTE.includes("fetchFacebookPages({"), "the route delegates listing to the module");
  assert.ok(ROUTE.includes('discovery.kind === "failed"'), "…and handles the failure kind");
  assert.ok(
    ROUTE.includes('fb_error: "pages-unavailable"'),
    "…as a visible, honest failure to the reader",
  );
});

test("a non-2xx Graph answer fails with its status and Graph error code", async () => {
  const { fetchImpl } = queueFetch([
    { body: { error: { code: 190, message: "Invalid OAuth access token" } }, status: 401, ok: false },
  ]);

  const result = await fetchFacebookPages({
    userToken: TOKEN,
    appsecretProof: PROOF,
    graphBase: GRAPH_BASE,
    fetchImpl,
  });

  assert.deepEqual(result, { kind: "failed", status: 401, graphCode: 190 });
});

test("a transport failure on page 1 is a network-error the route surfaces", async () => {
  const { fetchImpl } = queueFetch([new Error("ECONNRESET")]);

  const result = await fetchFacebookPages({
    userToken: TOKEN,
    appsecretProof: PROOF,
    graphBase: GRAPH_BASE,
    fetchImpl,
  });

  assert.deepEqual(result, { kind: "network-error" });
  assert.ok(
    ROUTE.includes('discovery.kind === "network-error"'),
    "the route maps transport failures to its visible exit",
  );
});

test("D1: a failed follow-up page keeps the rows already found (partial, not silent)", async () => {
  const transport = queueFetch([{ body: PAGE_ONE_WITH_MORE }, new Error("network down")]);
  const transportResult = await fetchFacebookPages({
    userToken: TOKEN,
    appsecretProof: PROOF,
    graphBase: GRAPH_BASE,
    fetchImpl: transport.fetchImpl,
  });

  const transportOk = expectOk(transportResult);
  assert.equal(transportOk.pagination, "partial");
  assert.deepEqual(transportOk.pages, [ROW_ONE]);
  assert.equal(transport.calls.length, 2);

  const envelope = queueFetch([
    { body: PAGE_ONE_WITH_MORE },
    { body: { error: { code: 200, message: "denied" } }, status: 200, ok: true },
  ]);
  const envelopeResult = await fetchFacebookPages({
    userToken: TOKEN,
    appsecretProof: PROOF,
    graphBase: GRAPH_BASE,
    fetchImpl: envelope.fetchImpl,
  });

  const envelopeOk = expectOk(envelopeResult);
  assert.equal(envelopeOk.pagination, "partial");
  assert.deepEqual(envelopeOk.pages, [ROW_ONE]);
});

/* --- Empty results and the host/version guard ----------------------------- */

test("an empty first page is a complete zero-Page discovery (route maps it to no-pages)", async () => {
  const { fetchImpl } = queueFetch([{ body: { data: [] } }]);

  const result = await fetchFacebookPages({
    userToken: TOKEN,
    appsecretProof: PROOF,
    graphBase: GRAPH_BASE,
    fetchImpl,
  });

  assert.deepEqual(result, { kind: "ok", pages: [], pagination: "complete" });
  assert.ok(ROUTE.includes('fb_error: "no-pages"'), "the route still maps zero Pages honestly");
});

test("a non-Graph host, an unversioned path or a broken base is refused before any fetch", async () => {
  for (const graphBase of [
    "https://evil.example/v25.0",
    "https://graph.facebook.com.evil.io/v25.0",
    "https://graph.facebook.com",
    "not a url at all",
  ]) {
    const { fetchImpl, calls } = queueFetch([]);

    const result = await fetchFacebookPages({
      userToken: TOKEN,
      appsecretProof: PROOF,
      graphBase,
      fetchImpl,
    });

    assert.deepEqual(
      result,
      { kind: "failed", status: 0, graphCode: "unsafe-base-url" },
      graphBase,
    );
    assert.equal(calls.length, 0, `zero requests may leave for ${graphBase}`);
  }
});
