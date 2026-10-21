/**
 * Browser-side caller for our own backend endpoint.
 *
 * IMPORTANT: this file runs in the browser and must never contain the API key.
 * It only knows the URL /api/chat. The key is added on the server.
 */

import type { ChatMessage } from "./types";
import { buildRequestWindow } from "./requestWindow";

export interface ChatApiResult {
  reply: ChatMessage;
}

export class ChatApiError extends Error {}

/** Thrown when the user cancels a reply before it arrives. */
export class ChatCancelledError extends Error {}

/** Base64 file payload produced by the composer. */
export interface AttachmentUpload {
  name: string;
  mimeType: string;
  data: string;
}

interface ApiErrorBody {
  error?: unknown;
}

const REQUEST_TIMEOUT_MS = 90_000;

export async function requestAssistantReply(
  messages: ChatMessage[],
  attachment?: AttachmentUpload | null,
  model?: string,
  externalSignal?: AbortSignal,
): Promise<ChatApiResult> {
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  // Lets the UI cancel an in-flight reply when the user presses stop.
  let wasCancelled = false;

  function handleExternalAbort() {
    wasCancelled = true;
    controller.abort();
  }

  if (externalSignal) {
    if (externalSignal.aborted) handleExternalAbort();
    else externalSignal.addEventListener("abort", handleExternalAbort, { once: true });
  }

  let response: Response;

  try {
    response = await fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: controller.signal,
      body: JSON.stringify({
        // Only the recent, user-aligned window is sent - never UI notices.
        // Without this, chats longer than the server's message cap failed
        // every send, retry and regenerate. See requestWindow.ts.
        messages: buildRequestWindow(messages).map((message) => ({
          role: message.role,
          content: message.content,
        })),
        ...(attachment ? { attachment } : {}),
        // The server re-checks this against its allowlist.
        ...(model ? { model } : {}),
      }),
    });
  } catch (error) {
    if (wasCancelled) {
      throw new ChatCancelledError("Reply stopped.");
    }

    if (error instanceof DOMException && error.name === "AbortError") {
      throw new ChatApiError("Supreme AI took too long to respond. Please try again.");
    }

    throw new ChatApiError(
      "Could not reach the Supreme AI server. Check that the development server is running.",
    );
  } finally {
    window.clearTimeout(timeout);
    externalSignal?.removeEventListener("abort", handleExternalAbort);
  }

  // The backend returns { reply: string } on success and { error: string } on
  // failure. Read the body once and decide which we got.
  let body: unknown;

  try {
    body = await response.json();
  } catch {
    throw new ChatApiError(
      `The Supreme AI server returned an unexpected response (status ${response.status}).`,
    );
  }

  if (!response.ok) {
    const message = (body as ApiErrorBody | null)?.error;
    throw new ChatApiError(
      typeof message === "string" && message.length > 0
        ? message
        : `Supreme AI could not complete the request (status ${response.status}).`,
    );
  }

  const reply = (body as { reply?: unknown } | null)?.reply;

  if (typeof reply !== "string" || reply.trim().length === 0) {
    throw new ChatApiError("Supreme AI returned an empty response.");
  }

  return {
    reply: {
      id: crypto.randomUUID(),
      role: "assistant",
      content: reply,
      createdAt: Date.now(),
    },
  };
}