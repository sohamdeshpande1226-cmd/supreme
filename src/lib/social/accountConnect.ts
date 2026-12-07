/**
 * The account-saving phase of the Facebook OAuth callback, extracted as a
 * testable unit.
 *
 * The callback keeps the route concerns (state cookie, token exchange,
 * Graph page listing, redirects); this module owns exactly what happens
 * AFTER a Page list exists:
 *
 *   phase 1 — seal and save every Facebook Page (the original loop,
 *             moved verbatim: same validation, same abort-on-first-error,
 *             same failure reasons the route turns into fb_error=save-failed);
 *   phase 2 — Instagram discovery + saving, ONLY when the caller says the
 *             Instagram scopes are enabled. It runs strictly after phase 1
 *             has fully succeeded and can never throw, so an Instagram
 *             failure cannot prevent or undo Facebook account saving.
 *
 * I/O is injected (`seal`, `save`, `fetchImpl`) — the production callback
 * passes tokenCrypto.encryptToken, saveSocialAccount and the global fetch;
 * the tests pass spies. Nothing here logs: the route turns the returned
 * counts and failure reasons into its existing, token-free log lines.
 */

import { connectInstagramAccounts } from "./instagramDiscovery.ts";
import type { GraphFetch, GraphPageRow } from "./instagramDiscovery.ts";
import type { SaveSocialAccountInput } from "../db/social-accounts.ts";
import { TokenCryptoError } from "./tokenCrypto.ts";

/**
 * Why the Facebook save phase stopped. `crypto` carries TokenCryptoError's
 * message (which names the env var only, never token material) so the
 * route can keep its exact log line; `save` is any other persistence
 * failure; `zero` means no Page row was valid enough to attempt.
 */
export type FacebookFailure =
  | { reason: "crypto"; message: string }
  | { reason: "save" }
  | { reason: "zero" };

export interface InstagramOutcome {
  /** "off" = flag disabled (or Facebook failed first); rest = ig redirect flag. */
  status: "off" | "connected" | "none" | "error";
  saved: number;
  errorPages: number;
  malformedPages: number;
}

export interface SaveConnectedAccountsInput {
  /** Page rows exactly as /me/accounts returned them (fields untrusted). */
  pages: readonly GraphPageRow[];
  /** The authenticated app user every row is saved under (null identity never reaches here). */
  userId: string;
  /** ISO expiry stamped on saved rows (from the token exchange). */
  tokenExpiresAt: string;
  /** True only when INSTAGRAM_SCOPES_ENABLED=1 (server-side flag). */
  instagramEnabled: boolean;
  /** Long-lived user token — powers the Instagram discovery reads. */
  userToken: string;
  /** HMAC-SHA256(user token, app secret) for every Graph request. */
  appsecretProof: string;
  seal(plaintext: string): string;
  save(input: SaveSocialAccountInput): Promise<unknown>;
  fetchImpl?: GraphFetch;
  graphBase?: string;
}

export interface SaveConnectedAccountsResult {
  facebookSaved: number;
  facebookFailure: FacebookFailure | null;
  instagram: InstagramOutcome;
}

const INSTAGRAM_OFF: InstagramOutcome = {
  status: "off",
  saved: 0,
  errorPages: 0,
  malformedPages: 0,
};

/**
 * Saves Facebook Page accounts, then (if enabled) discovers Instagram.
 *
 * NEVER THROWS: every failure is a value in the result, matching the
 * callback's original behaviour where any error became the save-failed
 * redirect instead of a 500.
 */
export async function saveConnectedAccounts(
  input: SaveConnectedAccountsInput,
): Promise<SaveConnectedAccountsResult> {
  try {
    // --- Phase 1: Facebook Pages (original loop semantics) ---------------
    let facebookSaved = 0;
    // Task 30R (D3): a Page id is persisted at most once per connect, so
    // duplicate ids in the response (possible when rows are collected
    // across pagination cursors) can neither double-save nor inflate the
    // count the UI displays. Validation runs FIRST, so a duplicate with a
    // usable token is never shadowed by an earlier invalid row — the
    // first VALID occurrence wins.
    const seenPageIds = new Set<string>();

    for (const page of input.pages) {
      if (
        typeof page.id !== "string" ||
        typeof page.access_token !== "string" ||
        page.access_token.length === 0
      ) {
        continue;
      }

      if (seenPageIds.has(page.id)) {
        continue;
      }

      seenPageIds.add(page.id);

      try {
        await input.save({
          userId: input.userId,
          platform: "facebook",
          platformUserId: page.id,
          accountName: typeof page.name === "string" ? page.name : null,
          encryptedToken: input.seal(page.access_token),
          tokenExpiresAt: input.tokenExpiresAt,
        });

        facebookSaved += 1;
      } catch (error) {
        // Abort on the first failure, exactly like the original loop did.
        return {
          facebookSaved,
          facebookFailure:
            error instanceof TokenCryptoError
              ? { reason: "crypto", message: error.message }
              : { reason: "save" },
          instagram: INSTAGRAM_OFF,
        };
      }
    }

    if (facebookSaved === 0) {
      return {
        facebookSaved,
        facebookFailure: { reason: "zero" },
        instagram: INSTAGRAM_OFF,
      };
    }

    // --- Phase 2: Instagram (flag-gated, strictly after Facebook) --------
    if (!input.instagramEnabled) {
      return { facebookSaved, facebookFailure: null, instagram: INSTAGRAM_OFF };
    }

    const ig = await connectInstagramAccounts({
      pages: input.pages,
      userToken: input.userToken,
      appsecretProof: input.appsecretProof,
      userId: input.userId,
      tokenExpiresAt: input.tokenExpiresAt,
      seal: input.seal,
      save: input.save,
      fetchImpl: input.fetchImpl,
      graphBase: input.graphBase,
    });

    return {
      facebookSaved,
      facebookFailure: null,
      instagram: {
        status: ig.status,
        saved: ig.saved,
        errorPages: ig.errorPages,
        malformedPages: ig.malformedPages,
      },
    };
  } catch {
    // Defensive: nothing above should throw. If something unexpected does,
    // preserve the original callback behaviour — any error became the
    // save-failed redirect, never a 500 and never a lost Facebook result.
    return {
      facebookSaved: 0,
      facebookFailure: { reason: "save" },
      instagram: INSTAGRAM_OFF,
    };
  }
}
