import { NextResponse } from "next/server";
import { getSocialAccounts } from "@/lib/db";
import { decryptToken } from "@/lib/social/tokenCrypto";
import { buildInstagramCredentials } from "@/lib/social/instagramConfig";
import {
  buildAppsecretProof,
  runPageInstagramMapping,
  type ConnectedPageRow,
} from "@/lib/social/pageInstagramMapping";
import { resolveUserId } from "@/lib/server/session";
import { rateLimitHeaders } from "@/lib/social/oauthStart";
import {
  createRateLimiter,
  evaluateOrigin,
  getClientKey,
  loadGuardConfig,
} from "@/lib/server/requestGuard";

/**
 * GET /api/instagram/mapping — reads the dedicated Instagram discovery
 * relationship for each of the current user's connected Facebook Pages.
 *
 * Answers: "which of MY Pages is linked to an Instagram professional
 * account?" Only pages saved by the Facebook connect flow can appear —
 * the row read is scoped to the session's user id, period. Each probe
 * uses that Page's own sealed token, decrypted server-side. Nothing is
 * saved, overwritten or deleted by this route.
 *
 * Relationship: GET {graph}/{page-id}?fields=instagram_business_account
 *   {id,username,account_type} — the long-standing field set previously
 *   proven working by the connect flow's IG discovery and explicitly
 *   marked UNVERIFIED in this build (see lib/social/pageInstagramMapping).
 *
 * Discovery-only: publishing does not exist here, and nothing in this
 * route will ever publish — it cannot (it is a read-only sweep that
 * only reports the linkages it finds).
 *
 * Token, sealed payload and appsecret_proof are server-side only; the
 * response carries status enums and public identity fields only (Page
 * id/name, IG ids + username, account type if present). No token, proof,
 * sealed blob or raw Graph response ever leaves this server.
 */

const guardConfig = loadGuardConfig(process.env);

/** Dedicated bucket; generous for a UI check, tiny against abuse. */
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
    console.warn("[Supreme AI] Rate limit hit on /api/instagram/mapping.");
    return NextResponse.json(
      { success: false, message: "Too many requests. Please wait a moment and try again." },
      { status: 429, headers: rateLimitHeaders(decision, Date.now()) },
    );
  }

  const userId = await resolveUserId(request.headers);

  if (userId === null) {
    return NextResponse.json(
      { success: false, message: "Authentication required" },
      { status: 401 },
    );
  }

  // Configuration gates. The dedicated Instagram app must be configured
  // (an incomplete Instagram app is an honest not-configured result —
  // never a Facebook fallback). The Facebook app secret builds the
  // per-token proof; without the Facebook app there is no proof
  // authority, so the mapping sweep is unavailable — plain and honest.
  const instagram = buildInstagramCredentials(process.env);
  if (!instagram.ok) {
    return NextResponse.json(
      { success: false, message: instagram.message },
      { status: 503 },
    );
  }

  // The Facebook app secret builds the per-token proof for each Page;
  // a server deployed without the Facebook app has no proof authority.
  const appSecret = process.env.FACEBOOK_APP_SECRET;

  if (!appSecret) {
    return NextResponse.json(
      {
        success: false,
        message: "Facebook sign-in is not configured on this server (FACEBOOK_APP_SECRET is not set).",
      },
      { status: 503 },
    );
  }

  const rows = await getSocialAccounts(userId);
  const pages: ConnectedPageRow[] = rows
    .filter((row) => (row as Record<string, unknown>).platform === "facebook")
    .map((row) => ({
      id: String((row as Record<string, unknown>).id ?? ""),
      platform_user_id:
        typeof (row as Record<string, unknown>).platform_user_id === "string"
          ? ((row as Record<string, unknown>).platform_user_id as string)
          : null,
      account_name:
        typeof (row as Record<string, unknown>).account_name === "string"
          ? ((row as Record<string, unknown>).account_name as string)
          : null,
      access_token:
        typeof (row as Record<string, unknown>).access_token === "string"
          ? ((row as Record<string, unknown>).access_token as string)
          : null,
      token_expires_at:
        (row as Record<string, unknown>).token_expires_at instanceof Date ||
        typeof (row as Record<string, unknown>).token_expires_at === "string"
          ? ((row as Record<string, unknown>).token_expires_at as string | Date)
          : null,
    }));

  const mapping = await runPageInstagramMapping({
    pages,
    decrypt: decryptToken,
    buildProof: (token) => buildAppsecretProof(appSecret, token),
  });

  if (mapping.kind === "no-pages") {
    return NextResponse.json({
      success: true,
      mapping: { status: "no-pages", pages: [] },
    });
  }

  return NextResponse.json({
    success: true,
    mapping: { status: "mapped", pages: mapping.pages },
  });
}
