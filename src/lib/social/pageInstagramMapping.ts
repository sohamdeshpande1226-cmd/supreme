/**
 * Facebook Page → Instagram Professional Account mapping (Task 43).
 *
 * WHAT THIS DOES
 *   For each Facebook Page row the authenticated user connected and saved
 *   (platform "facebook", sealed page token), ask the Facebook Graph API
 *   for the Instagram Professional (Business/Creator) account linked to
 *   that Page — if any. Page + IG relationship discovered during the
 *   connect flow (Phase-2 piggyback) answered it for the Graph version
 *   the callback pinned; this decision surface is a separate, read-only
 *   audience-skimming check that does not depend on that legacy path.
 *
 * GRAPH VERSION / ENDPOINT — READ THIS FIRST
 *   The host + version are inherited from the pinned Graph client
 *   conventions in this codebase (DEFAULT_GRAPH_BASE "https://graph.
 *   facebook.com/v25.0" — see pageDiscovery.ts and the OAuth callback);
 *   this build never verified those against Meta (no Meta app, no
 *   network). The exact relationship field is the long-standing one used
 *   by the connect flow's IG discovery:
 *
 *     GET {graph}/{page-id}?fields=instagram_business_account{id,username,account_type}
 *
 *   Fields requested: id, username — both documented; account_type is
 *   requested but TOLERATED MISSING — the mapping reports the link with
 *   accountType unset rather than fabricating an answer, exactly the
 *   "only if reliably available" the spec allows. If the operator's
 *   product rejects `account_type` as a field, remove it here and
 *   consult the official docs — nothing else in this file depends on
 *   it.
 *
 * TOKEN SOURCE, DETERMINISM, AND NEVER SAVING
 *   Each Page's OWN sealed token is used for its own probe — the user
 *   token from the connect flow is not needed (and is never read here).
 *   Nothing is written by this module: discovery-only, never persists or
 *   overwrites rows (a re-connection goes through the connect flow,
 *   same as always). Every failure folds into a per-page status — one
 *   broken Page can never take down the rest of the sweep.
 *
 * SECURITY: the page token rides Authorization (never a URL); the
 *   appsecret_proof (an HMAC — not secret material, designed by Meta to
 *   ride URLs) authenticates THIS token; every row's identity is scoped
 *   to the session's user id (the route reads ONLY the owning user's
 *   rows); nothing here logs or returns a token, proof, sealed payload
 *   or raw Graph response.
 */

import { createHmac } from "node:crypto";

export const GRAPH_BASE_V25 = "https://graph.facebook.com/v25.0";

/** The exact field set requested for the linked IG account. Pinned once. */
export const MAPPING_FIELDS = "instagram_business_account{id,username,account_type}";

const ID_PATTERN = /^\d{1,32}$/;
const USERNAME_PATTERN = /^[A-Za-z0-9._]{1,30}$/;

/** Per-page outcome of the probe. Honest, never guessed. */
export type MappingStatus =
  | "linked"
  /** Page has NO linked Instagram account (a clean negative, not an error). */
  | "not-linked"
  /** A linked IG exists but is not a Professional account (PERSONAL, or an unknown/unverified type). */
  | "unsupported-type"
  | "expired-token"
  | "unreadable-token"
  | "token-rejected"
  | "permission-denied"
  | "failed"
  | "malformed-response";

export interface MappingEntry {
  /** Account row id (stable reference for the UI). */
  pageAccountId: string;
  /** Facebook Page id (Graph level). */
  pageId: string;
  /** Page name as saved on the row — the owner sees their own name. */
  pageName: string | null;
  status: MappingStatus;
  /** Only on "linked". */
  linked?: {
    instagramAccountId: string;
    username: string;
    accountType?: "BUSINESS" | "CREATOR" | "PERSONAL";
  };
}

export interface ConnectedPageRow {
  id: string;
  platform_user_id: string | null;
  account_name: string | null;
  access_token: string | null;
  token_expires_at: string | Date | null;
}

export type FetchLike = (
  url: string,
  init?: RequestInit,
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export interface MappingResult {
  kind: "no-pages" | "mapped";
  pages: MappingEntry[];
}

/** Parses the nested IG payload. No guessing: anything off -> invalid. */
export function parseLinkedAccount(data: unknown): {
  id: string;
  username: string;
  accountType: "BUSINESS" | "CREATOR" | "PERSONAL" | null;
} | null {
  if (!isRecord(data)) return null;
  const node = data.instagram_business_account;
  if (!isRecord(node)) return null;

  const id = node.id;
  if (typeof id !== "number" && typeof id !== "string") return null;
  const normalizedId = String(id);
  if (!ID_PATTERN.test(normalizedId)) return null;

  const rawUsername = node.username;
  // A mapping without a usable Instagram username is unusable — report
  // missing information, never a partial "linked" answer.
  const username =
    typeof rawUsername === "string" && USERNAME_PATTERN.test(rawUsername)
      ? rawUsername
      : null;

  if (username === null) return null;

  const rawType = node.account_type;
  const accountType =
    typeof rawType === "string" &&
    ["BUSINESS", "CREATOR", "PERSONAL"].includes(rawType.toUpperCase())
      ? (rawType.trim().toUpperCase() as "BUSINESS" | "CREATOR" | "PERSONAL")
      : null;

  return { id: normalizedId, username, accountType };
}

function graphErrorCode(data: unknown): number | null {
  if (!isRecord(data)) return null;
  const error = data.error;
  if (!isRecord(error)) return null;
  const code = (error as { code?: unknown }).code;
  return typeof code === "number" ? code : null;
}

/** Builds the per-token proof, exactly the FB-callback convention. */
export function buildAppsecretProof(appSecret: string, token: string): string {
  return createHmac("sha256", appSecret).update(token).digest("hex");
}

function tokenExpiresStamp(raw: string | Date | null): Date | null {
  if (raw === null || raw === undefined) return null;
  if (raw instanceof Date) return Number.isNaN(raw.getTime()) ? null : raw;
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/**
 * The mapping sweep. Injected everything for testability; the route wires
 * DB + crypto + app-secret + Graph.
 */
export async function runPageInstagramMapping(input: {
  pages: readonly ConnectedPageRow[];
  decrypt: (sealed: string) => string;
  buildProof: (token: string) => string;
  fetchImpl?: FetchLike;
  graphBase?: string;
  now?: Date;
}): Promise<MappingResult> {
  if (input.pages.length === 0) return { kind: "no-pages", pages: [] };

  const fetchImpl: FetchLike = input.fetchImpl ?? fetch;
  const graphBase = input.graphBase ?? GRAPH_BASE_V25;
  const now = input.now ?? new Date();

  const pages: MappingEntry[] = [];

  for (const page of input.pages) {
    pages.push(await probePage(page, { fetchImpl, graphBase, decrypt: input.decrypt, buildProof: input.buildProof, now }));
  }

  return { kind: "mapped", pages };
}

async function probePage(
  page: ConnectedPageRow,
  deps: {
    fetchImpl: FetchLike;
    graphBase: string;
    decrypt: (sealed: string) => string;
    buildProof: (token: string) => string;
    now: Date;
  },
): Promise<MappingEntry> {
  const base = {
    pageAccountId: page.id,
    pageId: page.platform_user_id ?? "",
    pageName: page.account_name,
  };

  // Expiry first: never spend a Meta call on a stamp that says the token is dead.
  const expiry = tokenExpiresStamp(page.token_expires_at);
  if (expiry !== null && expiry.getTime() <= deps.now.getTime()) {
    return { ...base, status: "expired-token" };
  }

  if (!page.access_token) return { ...base, status: "unreadable-token" };

  let accessToken: string;
  try {
    accessToken = deps.decrypt(page.access_token);
  } catch {
    return { ...base, status: "unreadable-token" };
  }

  const pageId = page.platform_user_id;
  if (pageId === null || !ID_PATTERN.test(pageId)) {
    return { ...base, status: "malformed-response" };
  }

  const url = new URL(`${deps.graphBase}/${encodeURIComponent(pageId)}/`);
  // FB Graph takes appsecret_proof as a QUERY parameter (same location the
  // connect flow's IG discovery uses): rewriting it to a header would
  // fail closed on every Meta version that wants the documented form.
  url.search = new URLSearchParams({
    fields: MAPPING_FIELDS,
    appsecret_proof: deps.buildProof(accessToken),
  }).toString();

  let response: { ok: boolean; status: number; json(): Promise<unknown> };
  let payload: unknown;

  try {
    response = await deps.fetchImpl(url.toString(), {
      cache: "no-store",
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    });
    payload = await response.json().catch(() => null);
  } catch {
    return { ...base, status: "failed" };
  }

  if (!response.ok) {
    const code = graphErrorCode(payload);
    if (response.status === 401 || response.status === 403 || code === 190) {
      return { ...base, status: "token-rejected" };
    }
    // FB Graph permission errors: 10 (OAuth), 100 (generic call fail),
    // 200 (permission) — all kept as the permission bucket.
    if (code === 10 || code === 100 || code === 200) {
      return { ...base, status: "permission-denied" };
    }
    return { ...base, status: "failed" };
  }

  if (isRecord(payload) && payload.error !== undefined) {
    return { ...base, status: "failed" };
  }

  const linked = parseLinkedAccount(payload);

  if (linked === null) {
    // A 200 response carrying error, or instagram_business_account absent,
    // or an unparseable shape all fall through to the honest outcomes:
    // absent -> clean negative; malformed -> explicit "failed to parse".
    const node = isRecord(payload) ? payload.instagram_business_account : undefined;
    if (node === undefined || node === null) {
      return { ...base, status: "not-linked" };
    }
    return { ...base, status: "malformed-response" };
  }

  // Only BUSINESS/CREATOR are Professional; anything else is not supported.
  if (linked.accountType === "PERSONAL") {
    return {
      ...base,
      status: "unsupported-type",
      linked: { instagramAccountId: linked.id, username: linked.username, accountType: "PERSONAL" },
    };
  }
  if (linked.accountType !== "BUSINESS" && linked.accountType !== "CREATOR") {
    return {
      ...base,
      status: "unsupported-type",
      linked: { instagramAccountId: linked.id, username: linked.username },
    };
  }

  return {
    ...base,
    status: "linked",
    linked: {
      instagramAccountId: linked.id,
      username: linked.username,
      accountType: linked.accountType,
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
