/**
 * Server-only wrapper around the Google Gemini API.
 *
 * SECURITY: this module reads GEMINI_API_KEY from the environment. The
 * `server-only` import below makes the build FAIL if this file is ever
 * imported from a component, so the key can never reach the browser.
 *
 * The API key is intentionally NOT prefixed with NEXT_PUBLIC_, because Next.js
 * only exposes variables with that prefix to client-side code.
 */

import "server-only";

import { GoogleGenAI } from "@google/genai";
import { resolveLanguageDirective } from "./language";
import { DEFAULT_MODEL_ID, isSupportedModel } from "./models";
// Shared with the browser (client-safe module): the client windows requests
// to this same size, so a long chat can never exceed the API's limits.
import { MAX_HISTORY_MESSAGES } from "../chat/requestWindow";

/**
 * Default model when the browser does not choose one.
 *
 * Measured latency on this project (simple question, thinking_level: "low"):
 *   gemini-3.8-flash  ~17.6 s   (reasoning model built for long agentic tasks)
 *   gemini-3.5-flash-lite ~6.1 s  <- chosen: fast enough for a chat UI
 *   gemini-3.1-flash-lite ~3.5 s
 *
 * GEMINI_MODEL in .env.local still wins, so a deploy can pin a model without a
 * code change. See src/lib/ai/models.ts for the list the UI can offer.
 */

/**
 * Protects the app from hanging if the provider is slow.
 * Kept below the browser's 90 s timeout so the server can return a clean,
 * readable error instead of the browser aborting first.
 */
const REQUEST_TIMEOUT_MS = 75_000;

const SYSTEM_PROMPT = [
  "You are Supreme AI, a helpful, friendly AI assistant.",
  "Answer clearly and concisely, using short paragraphs or bullet points where helpful.",
  "If you are unsure about something, say so instead of guessing.",
  "You are chatting inside a web app, so reply with plain text. Do not use markdown tables or HTML.",
].join(" ");

/** Thrown when the server is not configured (missing API key). */
export class GeminiConfigurationError extends Error {}

/** Thrown when Gemini itself fails or answers with nothing. */
export class GeminiUpstreamError extends Error {}

export interface ChatTurn {
  role: "user" | "assistant";
  content: string;
}

/** A validated file, already decoded from base64 on the server. */
export interface AttachmentInput {
  name: string;
  mimeType: string;
  bytes: Buffer;
}

// Reuse the client between requests instead of rebuilding it every time.
let cachedApiKey: string | null = null;
let cachedClient: GoogleGenAI | null = null;

function getClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY?.trim();

  if (!apiKey) {
    throw new GeminiConfigurationError(
      "The server is missing its AI API key. Add it to .env.local and restart the dev server.",
    );
  }

  if (!cachedClient || cachedApiKey !== apiKey) {
    cachedClient = new GoogleGenAI({ apiKey });
    cachedApiKey = apiKey;
  }

  return cachedClient;
}

/**
 * Shared access to the configured client for OTHER server-only features
 * (the Thumbnail Maker).
 *
 * The key is read, the client is cached and the missing-key error is thrown
 * in exactly one place - here - so a second feature never duplicates any of
 * that security-sensitive logic. Callers must be server-only modules.
 */
export function getSharedClient(): GoogleGenAI {
  return getClient();
}

/**
 * Decides which model to actually call.
 *
 * A model requested by the browser is only honoured when it is on the
 * allowlist, so a hand-crafted request cannot aim the app at an unexpected
 * (potentially billable) model. Anything else falls back to the configured
 * default.
 */
function getModelName(requested?: string): string {
  if (requested && isSupportedModel(requested)) {
    return requested;
  }

  const configured = process.env.GEMINI_MODEL?.trim();

  return configured || DEFAULT_MODEL_ID;
}

/**
 * Flattens the conversation into a single transcript, keeping only a rolling
 * window of recent turns so latency stays bounded as chats grow.
 *
 * We keep no server-side state: every request re-sends the window, so chats
 * survive server restarts and nothing is stored by Google (store: false).
 */
function buildTranscript(messages: ChatTurn[]): string {
  const recent = messages.slice(-MAX_HISTORY_MESSAGES);

  // Start at a user turn so the model always sees a clean conversation start.
  const startIndex = recent.findIndex((message) => message.role === "user");
  const window = startIndex === -1 ? recent : recent.slice(startIndex);

  const transcript = window
    .map((message) => {
      const speaker = message.role === "assistant" ? "Assistant" : "User";
      return `${speaker}: ${message.content}`;
    })
    .join("\n\n");

  const omitted = messages.length - window.length;

  // Be transparent about dropped history so the model is not misled.
  return omitted > 0
    ? `[Earlier conversation omitted: ${omitted} older messages]\n\n${transcript}`
    : transcript;
}

/** Sends the conversation to Gemini and returns the reply text. */
export async function generateSupremeReply(
  messages: ChatTurn[],
  attachment?: AttachmentInput,
  model?: string,
): Promise<string> {
  const client = getClient();
  const transcript = buildTranscript(messages);

  // Resolved here because this is the single point every AI feature goes
  // through, so anything added later inherits the behaviour automatically.
  const languageInstruction = resolveLanguageDirective(messages).instruction;

  // Text-only conversations send a plain array; multimodal ones add the file.
  const input: Array<
    | { type: "text"; text: string }
    | { type: "image"; data: string; mime_type: string }
    | { type: "document"; data: string; mime_type: string }
  > = [{ type: "text", text: transcript }];

  if (attachment) {
    const data = attachment.bytes.toString("base64");

    if (attachment.mimeType.startsWith("image/")) {
      input.push({ type: "image", data, mime_type: attachment.mimeType });
    } else {
      input.push({ type: "document", data, mime_type: attachment.mimeType });
    }
  }

  try {
    const interaction = await client.interactions.create(
      {
        model: getModelName(model),
        system_instruction: `${SYSTEM_PROMPT} ${languageInstruction}`,
        input,
        store: false,
        generation_config: { thinking_level: "low" },
      },
      { timeout: REQUEST_TIMEOUT_MS },
    );

    const reply = interaction.output_text?.trim();

    if (!reply) {
      throw new GeminiUpstreamError("The AI service returned an empty response.");
    }

    return reply;
  } catch (error) {
    // Preserve our own, safe error types untouched.
    if (error instanceof GeminiConfigurationError || error instanceof GeminiUpstreamError) {
      throw error;
    }

    // The raw SDK error can contain request details. We log it on the server
    // (it never reaches the browser) and return a generic failure.
    console.error("[Supreme AI] Gemini request failed:", error);

    throw new GeminiUpstreamError(
      "Supreme AI could not reach its AI service right now. Please try again in a moment.",
    );
  }
}