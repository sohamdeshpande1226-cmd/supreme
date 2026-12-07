import { NextResponse } from "next/server";
import { getSocialAccounts } from "@/lib/db";
import { decryptToken } from "@/lib/social/tokenCrypto";
import { buildInstagramCredentials } from "@/lib/social/instagramConfig";
import {
  runInstagramDiscovery,
  type ConnectedAccountRow,
} from "@/lib/social/instagramAccountDiscovery";
import { resolveUserId } from "@/lib/server/session";
import { rateLimitHeaders } from "@/lib/social/oauthStart";
import {
  createRateLimiter,
  evaluateOrigin,
  getClientKey,
  loadGuardConfig,
} from "@/lib/server/requestGuard";

/**
 * GET /api/instagram/discover — professional-account discovery for the
 * dedicated Instagram connection.
 *
 * The one API route that answers "is my connected Instagram account
 * allowed to publish later?" — it reads ONLY the current user's
 * Instagram row, decrypts the stored token server-side, and asks the
 * Instagram API for `account_type`:
 *
 *   BUSINESS / CREATOR -> status "eligible"    (professional, connect-only framing)
 *   PERSONAL           -> status "personal"    (explicit answer, not a guess)
 *   anything else      -> status "failed"      (unknown types are never guessed)
 *
 * No token, sealed payload or credential ever leaves the server; the
 * response carries status-shaped data only. This route does an external
 * call on the owner's Meta quota, so it applies a dedicated per-client
 * rate limit; the same-origin/origin policy matches the scheduler's
 * read routes (same-origin in production, loopback in development).
 *
 * Not a connection flow (that is /api/auth/instagram), not publishing
 * (none exists). Facebook credentials are never read — the Instagram
 * app from Task 40 is the only configuration considered.
 *
 * The exact endpoint/fields pinned in instagramAccountDiscovery are the
 * documented defaults for the Instagram API with Instagram Login — not
 * verified against Meta (see instagramOAuth.ts). Every failure mode
 * above fails closed with a specific status.
 */

const guardConfig = loadGuardConfig(process.env);

/** Dedicated bucket; generous for a UI re-check, small against abuse. */
const limiter = createRateLimiter({
  perClient: Math.min(guardConfig.perClientPerMinute, 20),
  global: guardConfig.globalPerMinute,
});

export async function GET(request: Request) {
  const originDecision = evaluateOrigin({
    origin: request.headers.get("origin"),
    host: request.headers.get("host"),
    config: guardConfig,
  });

  if (!originDecision.allowed) {
    return NextResponse.json(
      { success: false, message: "This origin is not allowed." },
      { status: 403 },
    );
  }

  const decision = limiter.check(getClientKey(request.headers));

  if (!decision.allowed) {
    console.warn("[Supreme AI] Rate limit hit on /api/instagram/discover.");
    return NextResponse.json(
      { success: false, message: "Too many requests. Please wait a moment and try again." },
      { status: 429, headers: rateLimitHeaders(decision, Date.now()) },
    );
  }

  const userId = await resolveUserId(request.headers);

  if (userId === null) {
    // Fail closed (Task 23): no validated session, no identity, no lookup.
    return NextResponse.json(
      { success: false, message: "Authentication required" },
      { status: 401 },
    );
  }

  // The dedicated Instagram app must be configured — never a Facebook fallback.
  const credentials = buildInstagramCredentials(process.env);
  if (!credentials.ok) {
    return NextResponse.json(
      { success: false, message: credentials.message },
      { status: 503 },
    );
  }

  const account = await runInstagramDiscovery({
    userId,
    getConnectedAccount: async () => {
      const rows = await getSocialAccounts(userId);
      const row = rows.find(
        (candidate) =>
          (candidate as Record<string, unknown>).platform === "instagram",
      );
      return (row as unknown as ConnectedAccountRow) ?? null;
    },
    decrypt: decryptToken,
  });

  switch (account.kind) {
    case "not-connected":
      return NextResponse.json({ success: true, discovery: { status: "not-connected" } });

    case "expired":
      return NextResponse.json({
        success: true,
        discovery: {
          status: "expired",
          message:
            "The stored Instagram connection has expired - reconnect it before trying again.",
        },
      });

    case "unreadable-token":
      return NextResponse.json({
        success: true,
        discovery: {
          status: "unreadable-token",
          message: "The stored Instagram connection could not be read. Please reconnect it.",
        },
      });

    case "network-error":
      // Code-only logging — never tokens or URLs carrying them.
      console.error("[Supreme AI] Instagram discovery: network error");
      return NextResponse.json({
        success: true,
        discovery: { status: "failed", message: "Instagram could not be reached. Please try again." },
      });

    case "token-rejected":
      console.warn("[Supreme AI] Instagram discovery: token rejected (expired or invalid)");
      return NextResponse.json({
        success: true,
        discovery: {
          status: "token-rejected",
          message:
            "Instagram rejected the stored connection (expired or invalid) - reconnect it and try again.",
        },
      });

    case "failed": {
      return NextResponse.json({
        success: true,
        discovery: { status: "failed", message: "Instagram could not complete the account check. Please try again." },
      });
    }

    case "invalid-response":
      return NextResponse.json({
        success: true,
        discovery: {
          status: "failed",
          message: "Instagram returned an unrecognised answer - the account type could not be verified.",
        },
      });

    case "eligible":
      return NextResponse.json({
        success: true,
        discovery: {
          status: "eligible",
          accountType: account.account.accountType,
          professional: true,
        },
      });

    case "personal":
      return NextResponse.json({
        success: true,
        discovery: {
          status: "personal",
          professional: false,
        },
      });
  }
}
