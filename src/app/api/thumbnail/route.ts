/**
 * POST /api/thumbnail — image generation for the AI Thumbnail Maker.
 *
 * Mirrors POST /api/chat in every security respect:
 *  - origin check + rate limiting via the shared requestGuard, applied
 *    BEFORE any work happens, so a blocked caller costs no API call;
 *  - the API key stays on the server (this file never sees it - the client
 *    module it calls reads the environment behind `server-only`);
 *  - the prompt and style are validated here against the shared caps and
 *    allowlist in thumbnailLogic, never trusted because they came from us;
 *  - errors are mapped to short, provider-neutral sentences - raw upstream
 *    details are logged on the server and never forwarded.
 *
 * The response carries image bytes only. No model id or provider name is
 * part of the contract.
 */

import { GeminiConfigurationError, GeminiUpstreamError } from "@/lib/ai/gemini";
import {
  ImageQuotaError,
  generateThumbnailImage,
} from "@/lib/ai/thumbnailImage";
import {
  createRateLimiter,
  evaluateOrigin,
  getClientKey,
  loadGuardConfig,
} from "@/lib/server/requestGuard";
import { buildThumbnailPrompt, validateThumbnailRequest } from "@/components/studio/thumbnailLogic";

function badRequest(message: string): Response {
  return Response.json({ error: message }, { status: 400 });
}

const guardConfig = loadGuardConfig(process.env);

/**
 * Image requests cost far more than a chat turn, so this endpoint gets half
 * the configured chat budget (still driven by the same RATE_LIMIT_* env vars).
 */
const limiter = createRateLimiter({
  perClient: Math.max(4, Math.floor(guardConfig.perClientPerMinute / 2)),
  global: Math.max(10, Math.floor(guardConfig.globalPerMinute / 2)),
});

function rateLimitHeaders(
  decision: { limit: number; remaining: number; resetAt: number },
): Record<string, string> {
  const retryAfterSeconds = Math.max(1, Math.ceil((decision.resetAt - Date.now()) / 1000));

  return {
    "X-RateLimit-Limit": String(decision.limit),
    "X-RateLimit-Remaining": String(Math.max(0, decision.remaining)),
    "X-RateLimit-Reset": String(Math.ceil(decision.resetAt / 1000)),
    "Retry-After": String(retryAfterSeconds),
  };
}

/** Origin check + rate limit, identical in spirit to the chat route. */
function guard(request: Request): {
  blocked: Response | null;
  decision: { limit: number; remaining: number; resetAt: number };
} {
  const originDecision = evaluateOrigin({
    origin: request.headers.get("origin"),
    host: request.headers.get("host"),
    config: guardConfig,
  });

  if (!originDecision.allowed) {
    return {
      blocked: Response.json(
        { error: "This origin is not allowed to use the Supreme AI API." },
        { status: 403 },
      ),
      decision: { limit: 0, remaining: 0, resetAt: 0 },
    };
  }

  const decision = limiter.check(getClientKey(request.headers));

  if (!decision.allowed) {
    // Logged without any client-supplied payload, so nothing sensitive lands here.
    console.warn(
      `[Supreme AI] Rate limit hit (${decision.scope}) for a client on /api/thumbnail.`,
    );

    return {
      blocked: Response.json(
        {
          error:
            decision.scope === "global"
              ? "Supreme AI is receiving too many requests from everyone right now. Please try again shortly."
              : "You are making thumbnails too quickly. Please wait a moment and try again.",
        },
        { status: 429, headers: rateLimitHeaders(decision) },
      ),
      decision,
    };
  }

  return { blocked: null, decision };
}

export async function POST(request: Request): Promise<Response> {
  // Cheapest possible rejection first: a blocked caller never reaches the
  // image service and therefore can never spend the API key.
  const { blocked, decision } = guard(request);

  if (blocked) return blocked;

  let body: unknown;

  try {
    body = await request.json();
  } catch {
    return badRequest("Could not read the request body.");
  }

  const parsed = validateThumbnailRequest(body);

  if (!parsed.ok) {
    return badRequest(parsed.error);
  }

  try {
    const thumbnail = await generateThumbnailImage(
      buildThumbnailPrompt(parsed.subject, parsed.styleId),
    );

    return Response.json(
      { image: thumbnail.imageBase64, mimeType: thumbnail.mimeType },
      { headers: rateLimitHeaders(decision) },
    );
  } catch (error) {
    if (error instanceof ImageQuotaError) {
      // The account has image generation switched off. Reported as 429 with
      // `code` so the tool can present it as an account state (with the full
      // billing explanation) rather than as a generic failure.
      return Response.json(
        { error: error.message, code: "image-billing-required" },
        { status: 429, headers: rateLimitHeaders(decision) },
      );
    }

    if (error instanceof GeminiConfigurationError) {
      // The key is missing. Say exactly what to do, without leaking a secret.
      return Response.json({ error: error.message }, { status: 503 });
    }

    if (error instanceof GeminiUpstreamError) {
      return Response.json({ error: error.message }, { status: 502 });
    }

    // Last-resort guard: never forward an unknown error (it may contain
    // request details) to the browser.
    console.error("[Supreme AI] Unexpected error in /api/thumbnail:", error);

    return Response.json(
      { error: "Something went wrong while creating your thumbnail." },
      { status: 500 },
    );
  }
}
