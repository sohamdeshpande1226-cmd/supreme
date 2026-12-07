/**
 * Paginated Facebook Page discovery for the OAuth callback (Task 30R, D1).
 *
 * Extracted from the callback so every pagination decision is unit-testable
 * on Node's test runner with an injected fetch — no network, no app, no
 * token. The module owns ONLY the Graph listing; session binding, token
 * exchange, sealing and saving stay in the route / accountConnect.
 *
 * Safety contract (each rule is pinned by tests/page-discovery.test.ts):
 *
 *  - HOST + VERSION RESTRICTED. Every request URL is built from the
 *    caller's graphBase, which must be the real Graph API origin
 *    (https://graph.facebook.com) carrying a /vX.Y path segment. Anything
 *    else is refused before a single fetch (kind "failed",
 *    code "unsafe-base-url").
 *  - UNTRUSTED RESPONSE DATA NEVER BECOMES A URL. The response's own
 *    `paging.next` is used ONLY as a boolean "there is more" — it can
 *    point at any host and (in Graph's real shape) carries token material,
 *    so it is never fetched. Continuation uses ONLY the `after` cursor,
 *    re-encoded as a query parameter on our own pinned URL (URLSearchParams
 *    handles escaping, so a cursor can never inject host or query).
 *  - LOOP PROTECTION + CAP. A cursor seen before stops the walk; so does
 *    MAX_DISCOVERY_PAGES, a hard ceiling on fetches per discovery.
 *  - HONEST OUTCOMES. First-page failures are reported as failures
 *    (HTTP/Graph error → kind "failed" with status + Graph code —
 *    including HTTP 200 with an error envelope; transport failure → kind
 *    "network-error"). A failure AFTER page 1 keeps the rows already
 *    collected and reports pagination "partial": the caller must flag the
 *    result as incomplete rather than imply a full inventory. An empty
 *    first page is a complete discovery of zero Pages (the caller maps it
 *    to no-pages); pagination can only be "partial" once a row exists, so
 *    a partial result always carries at least one Page.
 *  - NO TOKEN IN ANY URL. Authentication rides an Authorization: Bearer
 *    <user token> header on every request; URLs carry only `fields`,
 *    `appsecret_proof` (HMAC-SHA256 of the token with the app secret) and
 *    the optional `after` cursor. Nothing here logs, and the result types
 *    carry pages/counts only — never token material.
 *
 * Rows are passed through exactly as Graph returned them (fields
 * untrusted): validation and duplicate-id handling belong to the saving
 * phase (accountConnect), which is the persistence boundary.
 */

import type { GraphFetch, GraphPageRow } from "./instagramDiscovery.ts";

/** Fields the scheduler needs from each Page (unchanged from the original listing). */
const PAGE_FIELDS = "id,name,access_token";

/** Only this origin may ever be called — the Graph API itself. */
const ALLOWED_GRAPH_ORIGIN = "https://graph.facebook.com";

/** `/vX.Y` path segment required on the base (same version for the whole flow). */
const GRAPH_VERSION_PATH = /^\/v\d+\.\d+$/;

/**
 * Hard ceiling on Graph page fetches per discovery. Combined with Graph's
 * own per-response row limit this bounds both request count and memory,
 * and guarantees the walk terminates even if a hostile/buggy endpoint
 * hands out endless fresh cursors.
 */
export const MAX_DISCOVERY_PAGES = 10;

/** Cursors are short opaque strings; anything larger is treated as malformed. */
const MAX_CURSOR_LENGTH = 1024;

export type PageDiscoveryResult =
  /** First page (or a complete walk) succeeded. */
  | { kind: "ok"; pages: GraphPageRow[]; pagination: "complete" | "partial" }
  /** Graph answered, but not with a usable page list (incl. HTTP 200 error envelopes). */
  | { kind: "failed"; status: number; graphCode: number | "unknown" | "unsafe-base-url" }
  /** Transport-level failure (fetch rejected or the body was unreadable). */
  | { kind: "network-error" };

export interface FetchFacebookPagesInput {
  /** Long-lived user token — sent as a Bearer header, never as a URL parameter. */
  userToken: string;
  /** HMAC-SHA256(user token, app secret) — on every request, as before. */
  appsecretProof: string;
  /** Pinned Graph base (route passes GRAPH); validated before any fetch. */
  graphBase: string;
  fetchImpl?: GraphFetch;
}

/** Graph's error envelope code when present and numeric, else "unknown". */
function graphErrorCode(payload: { error?: unknown }): number | "unknown" {
  const error = payload.error;

  if (error !== null && typeof error === "object") {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "number") return code;
  }

  return "unknown";
}

/**
 * Lists the user's Pages, following Graph's `after` cursors until the
 * response stops promising more (or a limit trips). NEVER THROWS: every
 * failure mode is a value in the result, exactly like the original
 * inline listing — the route turns those values into its existing,
 * token-free log lines and redirects.
 */
export async function fetchFacebookPages(
  input: FetchFacebookPagesInput,
): Promise<PageDiscoveryResult> {
  // --- Host/version guard, before anything is fetched ---------------------
  let base: URL;

  try {
    base = new URL(input.graphBase.replace(/\/+$/, ""));
  } catch {
    return { kind: "failed", status: 0, graphCode: "unsafe-base-url" };
  }

  if (
    base.origin !== ALLOWED_GRAPH_ORIGIN ||
    !GRAPH_VERSION_PATH.test(base.pathname)
  ) {
    // Fail closed: a non-Graph host or an unversioned path means the
    // caller (or a future refactor) tried to point discovery somewhere
    // this module refuses to speak to. Zero requests are made.
    return { kind: "failed", status: 0, graphCode: "unsafe-base-url" };
  }

  const fetchImpl: GraphFetch = input.fetchImpl ?? fetch;
  const pages: GraphPageRow[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | null = null;
  let page = 0;

  for (;;) {
    page += 1;

    // Built ONLY from our pinned base + fixed path + escaped params —
    // never from anything the previous response supplied except the
    // `after` value, which goes through URLSearchParams (fully escaped).
    const url = new URL(`${base.toString()}/me/accounts`);
    const params = new URLSearchParams({
      fields: PAGE_FIELDS,
      appsecret_proof: input.appsecretProof,
    });

    if (cursor !== null) params.set("after", cursor);
    url.search = params.toString();

    let status: number;
    let ok: boolean;
    let body: unknown;

    try {
      const response = await fetchImpl(url.toString(), {
        cache: "no-store",
        // Bearer auth: the user token never appears in any URL, log or
        // result — only in this header, which never leaves the server.
        headers: { Authorization: `Bearer ${input.userToken}` },
      });

      status = response.status;
      ok = response.ok;
      body = await response.json();
    } catch {
      // Transport failure or unreadable body. On page 1 that is a plain
      // discovery failure; later it means pagination stopped early while
      // the rows already found remain valid.
      if (page === 1) return { kind: "network-error" };
      return { kind: "ok", pages, pagination: "partial" };
    }

    const payload: {
      data?: unknown;
      error?: unknown;
      paging?: unknown;
    } = body !== null && typeof body === "object" ? (body as { data?: unknown; error?: unknown; paging?: unknown }) : {};

    const code = graphErrorCode(payload);

    // Graph answers errors with a non-2xx status — and sometimes with
    // HTTP 200 plus an `error` object and no `data` array. Both are
    // discovery failures (D2), never an empty success.
    if (!ok || payload.error !== undefined || !Array.isArray(payload.data)) {
      if (page === 1) return { kind: "failed", status, graphCode: code };
      return { kind: "ok", pages, pagination: "partial" };
    }

    const rows = payload.data as GraphPageRow[];

    if (page === 1 && rows.length === 0) {
      // A complete discovery of zero Pages: the caller maps this to
      // no-pages. (Graph cannot promise more results for an empty edge;
      // treating it as complete keeps partial ⇒ at least one row.)
      return { kind: "ok", pages: [], pagination: "complete" };
    }

    pages.push(...rows);

    const paging: { cursors?: unknown; next?: unknown } =
      payload.paging !== null && typeof payload.paging === "object"
        ? (payload.paging as { cursors?: unknown; next?: unknown })
        : {};

    // `next` is only ever a boolean here — its URL is never requested.
    const hasNext = typeof paging.next === "string" && paging.next.length > 0;

    if (!hasNext) return { kind: "ok", pages, pagination: "complete" };

    if (rows.length === 0) {
      // More was promised but this page delivered nothing usable:
      // partial, never a silent "complete".
      return { kind: "ok", pages, pagination: "partial" };
    }

    const cursors: { after?: unknown } =
      paging.cursors !== null && typeof paging.cursors === "object"
        ? (paging.cursors as { after?: unknown })
        : {};
    const after = cursors.after;

    if (
      typeof after !== "string" ||
      after.length === 0 ||
      after.length > MAX_CURSOR_LENGTH ||
      seenCursors.has(after) ||
      page >= MAX_DISCOVERY_PAGES
    ) {
      // Missing/malformed cursor, a cursor we have already followed
      // (loop), or the page cap: stop honestly — the rows collected so
      // far are kept and the result is flagged partial.
      return { kind: "ok", pages, pagination: "partial" };
    }

    seenCursors.add(after);
    cursor = after;
  }
}
