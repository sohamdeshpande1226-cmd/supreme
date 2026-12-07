/**
 * Best-effort long-lived token upgrade for the Facebook OAuth callback
 * (Task 30R, D5) — extracted so BOTH outcomes are unit-testable:
 *
 *   - success: the long-lived token replaces the short-lived one, with
 *     the Graph-provided expiry when present (or the documented ~60-day
 *     Meta long-lived lifetime when the API omits `expires_in`);
 *   - ANY failure (non-2xx, unreadable body, missing/non-string token,
 *     network error): the caller's current token AND its real expiry are
 *     returned untouched — a failed upgrade must never silently extend or
 *     shorten the short-lived token's honest lifetime.
 *
 * The request shape is byte-compatible with the original inline code:
 * GET {graphBase}/oauth/access_token with grant_type=fb_exchange_token,
 * client_id, client_secret and fb_exchange_token — server-to-Graph only,
 * never surfaced to a client. This module logs nothing and returns token
 * material only to its caller (the route), never in an error or a result
 * field that could reach a response.
 */

import type { GraphFetch } from "./instagramDiscovery.ts";

/** Meta long-lived user tokens last ~60 days; used only when the API omits expires_in. */
export const LONG_LIVED_FALLBACK_SECONDS = 60 * 60 * 24 * 60;

export interface LongLivedUpgradeInput {
  /** Current (short-lived) user token. */
  userToken: string;
  /** Its real remaining lifetime in seconds — preserved on any failure. */
  expiresInSeconds: number;
  appId: string;
  appSecret: string;
  /** Pinned Graph base (route passes GRAPH). */
  graphBase: string;
  fetchImpl?: GraphFetch;
}

/** The token state after a (possibly failed) upgrade attempt. */
export interface TokenExpiryState {
  userToken: string;
  expiresInSeconds: number;
}

/**
 * Upgrades the token to a long-lived one, best effort. NEVER THROWS:
 * every failure path returns the input state unchanged.
 */
export async function upgradeToLongLivedToken(
  input: LongLivedUpgradeInput,
): Promise<TokenExpiryState> {
  const unchanged: TokenExpiryState = {
    userToken: input.userToken,
    expiresInSeconds: input.expiresInSeconds,
  };

  try {
    const url = new URL(`${input.graphBase.replace(/\/+$/, "")}/oauth/access_token`);

    url.search = new URLSearchParams({
      grant_type: "fb_exchange_token",
      client_id: input.appId,
      client_secret: input.appSecret,
      fb_exchange_token: input.userToken,
    }).toString();

    const fetchImpl: GraphFetch = input.fetchImpl ?? fetch;
    const response = await fetchImpl(url.toString(), { cache: "no-store" });

    if (!response.ok) return unchanged;

    const data = (await response.json()) as {
      access_token?: unknown;
      expires_in?: unknown;
    };

    if (typeof data.access_token !== "string" || data.access_token.length === 0) {
      return unchanged;
    }

    return {
      userToken: data.access_token,
      // A successful upgrade always adopts a real lifetime: Graph's
      // number when it sent one, otherwise Meta's documented ~60 days.
      expiresInSeconds:
        typeof data.expires_in === "number"
          ? data.expires_in
          : LONG_LIVED_FALLBACK_SECONDS,
    };
  } catch {
    // Network error, unreadable body or an unexpected throw: keep the
    // short-lived token and ITS expiry — never a partial swap.
    return unchanged;
  }
}
