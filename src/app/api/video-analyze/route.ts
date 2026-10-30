/**
 * POST /api/video-analyze — video analysis for the Video Analyzer tool.
 *
 * Mirrors POST /api/chat and POST /api/thumbnail in every security respect:
 *  - origin check + rate limiting via the shared requestGuard, applied
 *    BEFORE any work happens, so a blocked caller costs no API call;
 *  - the API key stays on the server (this file never sees it - the module
 *    it calls reads the environment behind `server-only`);
 *  - the request envelope is validated in the shared pure module: bare file
 *    name, allowlisted MIME type, base64 payload measured against the size
 *    cap from the payload itself, focus ids from the allowlist;
 *  - errors are mapped to short, provider-neutral sentences - raw upstream
 *    details are logged on the server and never forwarded.
 *
 * The response carries analysis text only. No model id, file reference or
 * provider name is part of the contract.
 */

import { GeminiConfigurationError, GeminiUpstreamError } from "@/lib/ai/gemini";
import {
  VideoQuotaError,
  VideoUnsupportedError,
  analyseVideo,
} from "@/lib/ai/videoAnalysis";
import {
  createRateLimiter,
  evaluateOrigin,
  getClientKey,
  loadGuardConfig,
} from "@/lib/server/requestGuard";
import {
  buildAnalysisPrompt,
  validateVideoRequest,
} from "@/components/studio/videoLogic";

function badRequest(message: string): Response {
  return Response.json({ error: message }, { status: 400 });
}

const guardConfig = loadGuardConfig(process.env);

/**
 * Analysing a video costs far more than a chat turn (whole clips are read),
 * so this endpoint gets a quarter of the configured chat budget (still
 * driven by the same RATE_LIMIT_* env vars).
 */
const limiter = createRateLimiter({
  perClient: Math.max(2, Math.floor(guardConfig.perClientPerMinute / 4)),
  global: Math.max(6, Math.floor(guardConfig.globalPerMinute / 4)),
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
      `[Supreme AI] Rate limit hit (${decision.scope}) for a client on /api/video-analyze.`,
    );

    return {
      blocked: Response.json(
        {
          error:
            decision.scope === "global"
              ? "Supreme AI is receiving too many requests from everyone right now. Please try again shortly."
              : "You are analysing videos too quickly. Please wait a moment and try again.",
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
  // analysis service and therefore can never spend the API key.
  const { blocked, decision } = guard(request);

  if (blocked) return blocked;

  let body: unknown;

  try {
    body = await request.json();
  } catch {
    return badRequest("Could not read the request body.");
  }

  const parsed = validateVideoRequest(body);

  if (!parsed.ok) {
    return badRequest(parsed.error);
  }

  const { values } = parsed;

  try {
    const analysis = await analyseVideo({
      fileName: values.fileName,
      videoBase64: values.videoBase64,
      mimeType: values.mimeType,
      sizeBytes: values.sizeBytes,
      focus: values.focus,
      prompt: buildAnalysisPrompt(values.focus),
    });

    return Response.json({ analysis }, { headers: rateLimitHeaders(decision) });
  } catch (error) {
    if (error instanceof VideoQuotaError) {
      // Rate limit or exhausted request quota: reported as 429 with `code`
      // so the tool can present it as a usage state rather than a failure.
      return Response.json(
        { error: error.message, code: "video-quota" },
        { status: 429, headers: rateLimitHeaders(decision) },
      );
    }

    if (error instanceof VideoUnsupportedError) {
      // THIS file was rejected. 422: the request was understood, the video
      // could not be processed.
      return Response.json(
        { error: error.message, code: "video-unsupported" },
        { status: 422, headers: rateLimitHeaders(decision) },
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
    console.error("[Supreme AI] Unexpected error in /api/video-analyze:", error);

    return Response.json(
      { error: "Something went wrong while analysing your video." },
      { status: 500 },
    );
  }
}
