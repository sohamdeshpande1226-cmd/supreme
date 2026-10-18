/**
 * POST /api/chat — the only endpoint the browser talks to.
 *
 * The browser sends the conversation, this route adds the API key and calls
 * Gemini, then returns plain reply text. The key never leaves the server.
 */

import {
  generateSupremeReply,
  GeminiConfigurationError,
  GeminiUpstreamError,
  type AttachmentInput,
  type ChatTurn,
} from "@/lib/ai/gemini";
import { isSupportedModel } from "@/lib/ai/models";
import {
  MAX_FILE_BYTES,
  getAttachmentKind,
  normaliseMimeType,
  validateAttachment,
} from "@/lib/attachments";
import {
  createRateLimiter,
  evaluateOrigin,
  getClientKey,
  loadGuardConfig,
} from "@/lib/server/requestGuard";

/** Guards against someone sending a huge payload to burn through credits. */
const MAX_MESSAGES = 40;
const MAX_MESSAGE_LENGTH = 8_000;
const MAX_TOTAL_LENGTH = 60_000;

/** Base64 grows the payload by ~33%, so cap the encoded string up front. */
const MAX_BASE64_LENGTH = Math.ceil(MAX_FILE_BYTES * 1.37) + 1024;

function badRequest(message: string): Response {
  return Response.json({ error: message }, { status: 400 });
}

/** Shared across requests so the counters survive between calls. */
const guardConfig = loadGuardConfig(process.env);

const limiter = createRateLimiter({
  perClient: guardConfig.perClientPerMinute,
  global: guardConfig.globalPerMinute,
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

/**
 * Blocks a request before any work happens, so a rejected caller can never
 * reach Gemini and therefore can never spend the API key.
 *
 * Returns the decision either way, so successful responses can still report
 * how much headroom the caller has left.
 */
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
      decision: { limit: 0, remaining: 0, resetAt: Date.now() },
    };
  }

  const decision = limiter.check(getClientKey(request.headers));

  if (!decision.allowed) {
    // Logged without any client-supplied payload, so nothing sensitive lands here.
    console.warn(
      `[Supreme AI] Rate limit hit (${decision.scope}) for a client on /api/chat.`,
    );

    return {
      blocked: Response.json(
        {
          error:
            decision.scope === "global"
              ? "Supreme AI is receiving too many requests from everyone right now. Please try again shortly."
              : "You are sending messages too quickly. Please wait a moment and try again.",
        },
        { status: 429, headers: rateLimitHeaders(decision) },
      ),
      decision,
    };
  }

  return { blocked: null, decision };
}

/** Validates the request body and returns a clean list of turns, or null. */
function parseMessages(body: unknown): ChatTurn[] | Response {
  if (typeof body !== "object" || body === null || !("messages" in body)) {
    return badRequest("Expected a JSON body with a 'messages' array.");
  }

  const raw = (body as { messages: unknown }).messages;

  if (!Array.isArray(raw) || raw.length === 0) {
    return badRequest("At least one message is required.");
  }

  if (raw.length > MAX_MESSAGES) {
    return badRequest("This conversation is too long. Start a new chat.");
  }

  const messages: ChatTurn[] = [];
  let totalLength = 0;

  for (const item of raw) {
    if (typeof item !== "object" || item === null) {
      return badRequest("Each message must be an object.");
    }

    const { role, content } = item as { role?: unknown; content?: unknown };

    if (role !== "user" && role !== "assistant") {
      return badRequest("Message role must be 'user' or 'assistant'.");
    }

    if (typeof content !== "string" || content.trim().length === 0) {
      return badRequest("Message content must be a non-empty string.");
    }

    const trimmed = content.slice(0, MAX_MESSAGE_LENGTH);
    totalLength += trimmed.length;

    messages.push({ role, content: trimmed });
  }

  if (totalLength > MAX_TOTAL_LENGTH) {
    return badRequest("This conversation is too long. Start a new chat.");
  }

  // A conversation must start with a user message for the model to answer.
  if (messages[0].role !== "user") {
    return badRequest("The conversation must start with a user message.");
  }

  return messages;
}

/**
 * Validates an uploaded file on the server.
 *
 * The browser is not trusted: the declared size is ignored and the DECODED
 * byte length is measured instead, so a forged "size" cannot slip past.
 */
function parseAttachment(body: unknown): AttachmentInput | Response | null {
  if (!("attachment" in (body as object))) return null;

  const raw = (body as { attachment?: unknown }).attachment;

  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "object") return badRequest("Invalid attachment.");

  const { name, mimeType, data } = raw as {
    name?: unknown;
    mimeType?: unknown;
    data?: unknown;
  };

  if (typeof name !== "string" || name.length === 0 || name.length > 200) {
    return badRequest("Attachment name is missing or too long.");
  }

  if (typeof mimeType !== "string") {
    return badRequest("Attachment type is missing.");
  }

  if (typeof data !== "string" || data.length === 0) {
    return badRequest("Attachment data is missing.");
  }

  if (data.length > MAX_BASE64_LENGTH) {
    return badRequest("That file is too large to upload.");
  }

  const normalisedType = normaliseMimeType(mimeType);

  if (!getAttachmentKind(normalisedType)) {
    return badRequest("Unsupported file type. Upload a PNG, JPG, WEBP, PDF or TXT file.");
  }

  // base64 must only contain the base64 alphabet (plus padding/whitespace).
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(data.replace(/\s/g, ""))) {
    return badRequest("Attachment data is not valid base64.");
  }

  const bytes = Buffer.from(data, "base64");

  if (bytes.byteLength === 0) {
    return badRequest("That file appears to be empty.");
  }

  // Re-check size against the real decoded bytes, not what the client claimed.
  const problem = validateAttachment({ name, mimeType: normalisedType, size: bytes.byteLength });

  if (problem) return badRequest(problem);

  return { name, mimeType: normalisedType, bytes };
}

/**
 * Reads the model the browser asked for.
 *
 * Only allowlisted ids are accepted. An unknown value is reported as a bad
 * request rather than silently replaced, so the UI and the server can never
 * disagree about which model is answering.
 */
function parseModel(body: unknown): string | Response | undefined {
  if (typeof body !== "object" || body === null || !("model" in body)) return undefined;

  const raw = (body as { model?: unknown }).model;

  // `null` means "no choice made", which is a normal case.
  if (raw === null || raw === undefined) return undefined;

  if (typeof raw !== "string" || !isSupportedModel(raw)) {
    return badRequest("Unknown model.");
  }

  return raw;
}

export async function POST(request: Request): Promise<Response> {
  // Cheapest possible rejection first: nothing below runs for a blocked caller,
  // so a throttled request costs no API call.
  const { blocked, decision } = guard(request);

  if (blocked) return blocked;

  let body: unknown;

  try {
    body = await request.json();
  } catch {
    return badRequest("Could not read the request body.");
  }

  const parsed = parseMessages(body);

  if (parsed instanceof Response) {
    return parsed;
  }

  const attachment = parseAttachment(body);

  if (attachment instanceof Response) {
    return attachment;
  }

  const model = parseModel(body);

  if (model instanceof Response) {
    return model;
  }

  try {
    const reply = await generateSupremeReply(parsed, attachment ?? undefined, model);

    return Response.json({ reply }, { headers: rateLimitHeaders(decision) });
  } catch (error) {
    if (error instanceof GeminiConfigurationError) {
      // The key is missing. Say exactly what to do, without leaking a secret.
      return Response.json({ error: error.message }, { status: 503 });
    }

    if (error instanceof GeminiUpstreamError) {
      return Response.json({ error: error.message }, { status: 502 });
    }

    // Last-resort guard: never forward an unknown error (it may contain
    // request details) to the browser.
    console.error("[Supreme AI] Unexpected error in /api/chat:", error);

    return Response.json(
      { error: "Something went wrong while talking to Supreme AI." },
      { status: 500 },
    );
  }
}