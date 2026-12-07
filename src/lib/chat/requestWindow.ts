/**
 * The request window: which slice of a chat is actually sent to /api/chat.
 *
 * Client-safe and dependency-free (only `import type`, like integrity.ts), so
 * BOTH sides can share one definition of "recent window":
 *   - the browser (src/lib/chat/api.ts) trims before every request;
 *   - any server-side AI route can import MAX_HISTORY_MESSAGES, so the
 *     two can never drift apart.
 *
 * Why this exists: the API route rejects any request with more than 40
 * messages (a security backstop against huge payloads), but the client used
 * to send the ENTIRE chat. Past 40 messages every send, retry and regenerate
 * failed permanently with "This conversation is too long. Start a new chat."
 * - with no recovery inside the chat, even though the model only ever saw the
 *   newest 12 messages anyway.
 */

import type { ChatMessage } from "./types";

/**
 * Only the most recent turns are sent to the AI service.
 *
 * Measured on this project (same question, free tier):
 *   0 prior turns  -> ~21 input tokens  -> ~12.8 s average
 *   10 prior turns -> ~453 input tokens -> ~33.4 s average (one run hit 79 s)
 *   30 prior turns -> ~1353 input tokens -> ~26.5 s average
 *
 * Re-sending the whole conversation made every later reply dramatically
 * slower, so we keep a rolling window instead. Older messages stay visible in
 * the UI and are still saved locally.
 *
 * Must stay well under the server's 40-message backstop in
 * src/app/api/chat/route.ts, so a windowed request can never be rejected.
 */
export const MAX_HISTORY_MESSAGES = 12;

/**
 * Trims a stored chat down to the window that is safe to request with.
 *
 * Three steps, in order:
 *   1. Drop `notice` messages - failure notices are UI, never conversation,
 *      and the API rejects unknown roles.
 *   2. Keep only the newest MAX_HISTORY_MESSAGES turns, so the payload stays
 *      under the server's limits however long the chat gets.
 *   3. Start the window at a user message, so the model never sees a reply
 *      whose question was trimmed away.
 *
 * The newest message is always kept: it is the request being made right now
 * (a fresh send, a regenerate, or a retry), and every one of those histories
 * ends with the unanswered user message. The input array is never mutated.
 */
export function buildRequestWindow(messages: ChatMessage[]): ChatMessage[] {
  const turns = messages.filter((message) => message.role !== "notice");

  const recent = turns.slice(-MAX_HISTORY_MESSAGES);

  // Start at a user turn so the model always sees a clean conversation start.
  // recent[0] is already a user turn in the common case, so this is a no-op.
  const startIndex = recent.findIndex((message) => message.role === "user");

  return startIndex <= 0 ? recent : recent.slice(startIndex);
}
