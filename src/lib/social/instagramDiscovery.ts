/**
 * Instagram account discovery for the scheduler's Facebook connect flow.
 *
 * Phase 1 scope: CONNECTION ONLY. This module finds the professional
 * (Business or Creator) Instagram account linked to a Facebook Page and
 * hands back its identity — it never publishes anything, and no Instagram
 * publishing permission is requested anywhere in this phase.
 *
 * Discovery follows Meta's documented path:
 *
 *   1. GET /me/accounts                       (already done by the callback)
 *   2. GET /{page-id}?fields=instagram_business_account{id,username}
 *        with a User access token that has instagram_basic + pages_show_list
 *   3. a Page with no linked professional account simply omits the field —
 *        that is a normal, successful answer, not an error
 *
 * Everything is I/O-injected: Graph reads go through `fetchImpl`, so the
 * tests exercise real response shapes on Node's test runner without a
 * network, a Facebook app or a token. Every request authenticates with
 * the user token via an Authorization: Bearer header (Task 31R — the
 * token never appears in any URL) and carries appsecret_proof
 * (HMAC-SHA256 of the user token with the app secret), exactly like the
 * existing Page listing. These functions return ids and usernames only —
 * a token never appears in any result, log line or error.
 *
 * Keep DEFAULT_GRAPH_BASE in step with the GRAPH constant in the Facebook
 * OAuth callback (same Graph API version for the whole flow).
 */

import type { SaveSocialAccountInput } from "../db/social-accounts.ts";

/** One Facebook Page row as the Graph API returned it (fields untrusted). */
export interface GraphPageRow {
  id?: unknown;
  name?: unknown;
  access_token?: unknown;
}

/** A discovered Instagram professional account. */
export interface InstagramCandidate {
  /** The Instagram user id (1784…) — becomes social_accounts.platform_user_id. */
  igUserId: string;
  /** Validated username, or null when absent/unusable (account_name). */
  username: string | null;
  /** The Facebook Page it was discovered through. */
  pageId: string;
}

export interface DiscoveryResult {
  accounts: InstagramCandidate[];
  /** Pages whose Graph call failed (HTTP, Graph error body or network). */
  errorPages: number;
  /** Pages whose payload could not be trusted (bad id shape). */
  malformedPages: number;
  /** Pages that answered cleanly — with or without a linked account. */
  checkedPages: number;
}

export type GraphFetch = (
  url: string,
  init?: RequestInit,
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

/** Same Graph version the Facebook callback uses (see note above). */
export const DEFAULT_GRAPH_BASE = "https://graph.facebook.com/v25.0";

/** Instagram/Page ids are numeric strings; anything else is unusable. */
const ID_PATTERN = /^\d{1,32}$/;

/** Instagram usernames: 1–30 chars of letters, digits, "." and "_". */
const USERNAME_PATTERN = /^[A-Za-z0-9._]{1,30}$/;

export interface DiscoverInput {
  pageIds: readonly string[];
  /** Long-lived Facebook user token (carries instagram_basic when enabled). */
  userToken: string;
  appsecretProof: string;
  fetchImpl?: GraphFetch;
  graphBase?: string;
}

/**
 * Asks each Page for its linked Instagram professional account.
 *
 * Never throws: a failed page is counted and the loop continues, so one
 * broken edge can never take down discovery for the remaining Pages.
 */
export async function discoverInstagramAccounts(
  input: DiscoverInput,
): Promise<DiscoveryResult> {
  const fetchImpl: GraphFetch = input.fetchImpl ?? fetch;
  const graphBase = input.graphBase ?? DEFAULT_GRAPH_BASE;
  const result: DiscoveryResult = {
    accounts: [],
    errorPages: 0,
    malformedPages: 0,
    checkedPages: 0,
  };

  for (const pageId of input.pageIds) {
    const url = new URL(
      `${graphBase}/${encodeURIComponent(pageId)}/`,
    );
    url.search = new URLSearchParams({
      fields: "instagram_business_account{id,username}",
      appsecret_proof: input.appsecretProof,
    }).toString();

    let payload: unknown;

    try {
      const response = await fetchImpl(url.toString(), {
        cache: "no-store",
        // Task 31R (D-IG): authenticate with the user token via a header —
        // without it Graph rejects every request as unauthenticated — while
        // keeping the token out of the URL entirely; appsecret_proof below
        // still proves the token is paired with our app secret.
        headers: { Authorization: `Bearer ${input.userToken}` },
      });

      if (!response.ok) {
        result.errorPages += 1;
        continue;
      }

      payload = await response.json();
    } catch {
      // Network failure or an unparseable body — count it, keep going.
      result.errorPages += 1;
      continue;
    }

    if (payload === null || typeof payload !== "object") {
      result.errorPages += 1;
      continue;
    }

    const data = payload as { instagram_business_account?: unknown; error?: unknown };

    if (data.error !== undefined) {
      // Graph can return 200 with an error envelope — treat it as a failure.
      result.errorPages += 1;
      continue;
    }

    const raw = data.instagram_business_account;

    if (raw === undefined || raw === null) {
      // The field is omitted when the Page has no linked professional
      // account: a clean, successful "there is none".
      result.checkedPages += 1;
      continue;
    }

    if (typeof raw !== "object") {
      result.malformedPages += 1;
      continue;
    }

    const id = (raw as { id?: unknown }).id;

    if (typeof id !== "string" || !ID_PATTERN.test(id)) {
      result.malformedPages += 1;
      continue;
    }

    const rawUsername = (raw as { username?: unknown }).username;
    const username =
      typeof rawUsername === "string" && USERNAME_PATTERN.test(rawUsername)
        ? rawUsername
        : null;

    result.accounts.push({ igUserId: id, username, pageId });
    result.checkedPages += 1;
  }

  return result;
}

export interface InstagramConnectInput {
  /** Page rows as returned by /me/accounts (id + access_token strings). */
  pages: readonly GraphPageRow[];
  /** User token used for the discovery reads. */
  userToken: string;
  appsecretProof: string;
  /** The authenticated app user these rows belong to (null identity never reaches here). */
  userId: string;
  /** ISO expiry stamped on the saved rows (same semantics as FB rows). */
  tokenExpiresAt: string;
  /** Sealer — must be tokenCrypto.encryptToken in production. */
  seal(plaintext: string): string;
  /** Persister — must be saveSocialAccount in production. */
  save(input: SaveSocialAccountInput): Promise<unknown>;
  fetchImpl?: GraphFetch;
  graphBase?: string;
}

export interface InstagramConnectResult {
  /** connected = at least one row saved; none = nothing linked; error = something failed. */
  status: "connected" | "none" | "error";
  saved: number;
  checkedPages: number;
  errorPages: number;
  malformedPages: number;
}

/**
 * Discovery + sealing + saving for Instagram rows. NEVER THROWS: every
 * failure folds into `status: "error"` so the caller's Facebook result
 * can never be lost to an Instagram problem.
 *
 * Token choice (Phase 1): each Instagram row stores the access token of
 * the Facebook Page it was discovered from — the same token type Facebook
 * rows already keep — sealed with tokenCrypto before it reaches `save`.
 * No Instagram publishing call exists yet, so the token type is verified
 * by the manual connect check, not by a live publish.
 */
export async function connectInstagramAccounts(
  input: InstagramConnectInput,
): Promise<InstagramConnectResult> {
  try {
    // Only Pages with a usable id AND token can produce a savable row.
    const eligible: Array<{ id: string; token: string }> = [];

    for (const page of input.pages) {
      if (
        typeof page.id === "string" &&
        page.id.length > 0 &&
        typeof page.access_token === "string" &&
        page.access_token.length > 0
      ) {
        eligible.push({ id: page.id, token: page.access_token });
      }
    }

    const discovery = await discoverInstagramAccounts({
      pageIds: eligible.map((page) => page.id),
      userToken: input.userToken,
      appsecretProof: input.appsecretProof,
      fetchImpl: input.fetchImpl,
      graphBase: input.graphBase,
    });

    const tokenByPage = new Map(eligible.map((page) => [page.id, page.token]));

    let saved = 0;
    let saveFailed = false;

    for (const candidate of discovery.accounts) {
      const pageToken = tokenByPage.get(candidate.pageId);

      if (pageToken === undefined) {
        // Cannot happen (candidates come from eligible pages) — refuse to
        // guess a token rather than store the wrong one.
        saveFailed = true;
        continue;
      }

      try {
        // Seal immediately before saving: the plaintext token exists only
        // inside this iteration and never reaches the caller or `save`.
        const sealed = input.seal(pageToken);

        await input.save({
          userId: input.userId,
          platform: "instagram",
          platformUserId: candidate.igUserId,
          accountName: candidate.username,
          encryptedToken: sealed,
          tokenExpiresAt: input.tokenExpiresAt,
        });

        saved += 1;
      } catch {
        // Sealing or saving failed for this row. Swallow the message on
        // purpose: crypto/DB errors can carry configuration detail and
        // this module logs nothing — the counts tell the honest story.
        saveFailed = true;
      }
    }

    const failures = discovery.errorPages + discovery.malformedPages + (saveFailed ? 1 : 0);
    const status =
      saved > 0 ? "connected" : failures > 0 ? "error" : "none";

    return {
      status,
      saved,
      checkedPages: discovery.checkedPages,
      errorPages: discovery.errorPages,
      malformedPages: discovery.malformedPages,
    };
  } catch {
    // Defensive: nothing above should throw, but the contract is absolute —
    // an Instagram problem must surface as an error status, never as an
    // exception that could take the Facebook connect down with it.
    return {
      status: "error",
      saved: 0,
      checkedPages: 0,
      errorPages: 0,
      malformedPages: 0,
    };
  }
}
