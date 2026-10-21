/**
 * Conversation-integrity rules: regenerate, drafts, delete.
 *
 * Like src/lib/server/requestGuard.ts, this module is deliberately free of
 * React, storage and any RUNTIME project import (only `import type`, which the
 * TypeScript loader erases). That is what lets the rules be unit tested on
 * Node's built-in test runner with no DOM and no test framework - see
 * tests/chat-integrity.test.ts.
 *
 * Four rules live here, each of which used to be a real bug:
 *
 *   1. Regenerating a reply must never destroy the previous one. The new
 *      answer is only committed AFTER it arrives, so stopping, failing or
 *      timing out leaves the old reply exactly where it was.
 *   2. Every chat owns its own draft. Switching chats must never carry typed
 *      text across, and one chat's draft must never overwrite another's.
 *   3. Deleting a chat selects a sensible neighbour instead of silently
 *      jumping to whatever chat happens to be newest.
 *   4. A failed request can be retried: the SAME unanswered request is resent
 *      with the same context, nothing is committed until a reply exists, and
 *      no user or assistant message is ever duplicated.
 */

import type { ChatMessage } from "./types";

// ---------------------------------------------------------------------------
// 1. Regeneration
// ---------------------------------------------------------------------------

export interface RegenerationPlan {
  /** Conversation to resend: everything before the reply being replaced. */
  history: ChatMessage[];
  /** Id of the assistant reply that stays on screen until a new one lands. */
  targetId: string;
}

/**
 * Works out what to resend when the user asks for the reply again.
 *
 * Returns null when there is no assistant reply to replace, which is the case
 * for a chat that has only the user's message (for example right after a
 * request failed). Callers must then do nothing at all - no save, no request.
 */
export function planRegeneration(messages: ChatMessage[]): RegenerationPlan | null {
  const targetIndex = messages.findLastIndex((message) => message.role === "assistant");

  // index 0 would mean replacing a reply that has no question before it.
  if (targetIndex <= 0) return null;

  const target = messages[targetIndex];
  if (!target) return null;

  return { history: messages.slice(0, targetIndex), targetId: target.id };
}

/**
 * Puts a freshly generated reply exactly where the old one was.
 *
 * The input array is never mutated, so the copy React is currently rendering
 * stays valid until the store notifies it. If the old reply has somehow gone
 * (a second tab deleted it), the new reply is APPENDED rather than dropped, so
 * the answer can never be silently lost.
 */
export function replaceMessageAt(
  messages: ChatMessage[],
  targetId: string,
  reply: ChatMessage,
): ChatMessage[] {
  if (!messages.some((message) => message.id === targetId)) {
    return [...messages, reply];
  }

  return messages.map((message) => (message.id === targetId ? reply : message));
}

export interface RegenerateInput {
  /** The chat's messages as they are on screen, old reply included. */
  messages: ChatMessage[];
  /** Performs the request. Throws on failure, which this function allows. */
  request: (history: ChatMessage[]) => Promise<ChatMessage>;
  /** Persists the chat. Called AT MOST ONCE, and only after a reply exists. */
  commit: (messages: ChatMessage[]) => void;
}

/**
 * Runs a regeneration as a sequence.
 *
 * This is the fix for "regenerating destroys the answer". Note what is absent:
 * there is no commit before `await request(...)`. A rejection therefore leaves
 * the chat untouched and travels up to the caller, which decides whether the
 * user cancelled (nothing to say) or the request failed (show a notice).
 */
export async function regenerateLastReply(input: RegenerateInput): Promise<ChatMessage[]> {
  const plan = planRegeneration(input.messages);

  // Nothing to replace: do not touch the chat at all.
  if (!plan) return input.messages;

  const reply = await input.request(plan.history);
  const next = replaceMessageAt(input.messages, plan.targetId, reply);

  input.commit(next);

  return next;
}

// ---------------------------------------------------------------------------
// 2. Per-chat drafts
// ---------------------------------------------------------------------------

/**
 * Bucket for the composer text of a chat that does not exist yet.
 *
 * A chat id can never equal this (ids are generated UUIDs), so the new-chat
 * draft can never collide with a real conversation.
 */
export const NEW_CHAT_DRAFT_KEY = "__new_chat__";

/** Which draft a given chat owns. */
export function draftKeyFor(chatId: string | null): string {
  return chatId ?? NEW_CHAT_DRAFT_KEY;
}

/** Writes one chat's draft, leaving every other chat's untouched. */
export function writeDraft(
  drafts: Record<string, string>,
  key: string,
  value: string,
): Record<string, string> {
  return { ...drafts, [key]: value };
}

/**
 * Forgets a draft, used when its chat is deleted.
 *
 * Returns the SAME object when there is nothing to drop, so React can skip a
 * pointless re-render.
 */
export function dropDraft(
  drafts: Record<string, string>,
  key: string,
): Record<string, string> {
  if (!(key in drafts)) return drafts;

  const next = { ...drafts };
  delete next[key];
  return next;
}

// ---------------------------------------------------------------------------
// 3. Delete selection
// ---------------------------------------------------------------------------

/**
 * Picks the chat that takes over after one is deleted.
 *
 * `sortedIds` is the sidebar order, newest first. The neighbour directly below
 * the deleted row is the natural replacement (that is where the eye already
 * is); if the deleted chat was the last one, the one above it wins; an empty
 * list falls back to null, which shows the welcome screen.
 */
export function nextChatAfterDelete(sortedIds: string[], deletedId: string): string | null {
  const index = sortedIds.indexOf(deletedId);

  if (index === -1) return sortedIds[0] ?? null;

  return sortedIds[index + 1] ?? sortedIds[index - 1] ?? null;
}

// ---------------------------------------------------------------------------
// 4. Retry after a failed request
// ---------------------------------------------------------------------------

export interface RetryPlan {
  /**
   * The conversation to resend: every real turn up to and including the
   * unanswered request, with UI notices stripped out (they are app output,
   * never conversation, and the API layer filters them too).
   */
  history: ChatMessage[];
  /**
   * Set only when the failed attempt was a regeneration: the old answer this
   * retry supersedes. It is dropped only AFTER the replacement reply exists.
   */
  supersededId?: string;
}

/**
 * Works out what a Retry button should resend.
 *
 * A failed attempt always ends the chat with one or more `notice` messages -
 * that is the only signal that something actually failed (a cancelled request
 * appends nothing, so it never plans a retry). What the notice trails says
 * which kind of failure it was:
 *
 *   - ...user message, notice   -> the send failed; resend that same request.
 *   - ...assistant reply, notice -> a regeneration failed; ask again for that
 *     answer and supersede it once a new one arrives.
 *
 * Returns null when there is nothing to retry: no trailing notice (the last
 * attempt succeeded), or no real message to build a request from.
 */
export function planRetry(messages: ChatMessage[]): RetryPlan | null {
  let anchorIndex = messages.length - 1;

  while (anchorIndex >= 0 && messages[anchorIndex]!.role === "notice") {
    anchorIndex -= 1;
  }

  const anchor = messages[anchorIndex];

  // Everything after the anchor is a failure notice, so something failed.
  const failed = anchorIndex < messages.length - 1;
  if (!anchor || !failed) return null;

  // The request itself: real turns only, ending with the unanswered message.
  const history = messages.slice(0, anchorIndex + 1).filter((m) => m.role !== "notice");

  if (anchor.role === "user") {
    return { history };
  }

  if (anchor.role === "assistant") {
    return { history: history.slice(0, -1), supersededId: anchor.id };
  }

  return null;
}

export interface RetryInput {
  plan: RetryPlan;
  /** The chat's messages as they are on screen, failure notices included. */
  messages: ChatMessage[];
  /** Performs the request. Throws on failure, which this function allows. */
  request: (history: ChatMessage[]) => Promise<ChatMessage>;
  /** Persists the chat. Called AT MOST ONCE, and only after a reply exists. */
  commit: (messages: ChatMessage[]) => void;
}

/**
 * Runs a retry as a sequence.
 *
 * Like `regenerateLastReply`, there is no commit before `await request(...)`,
 * so a rejection (or a Stop) leaves the chat exactly as it was - the failure
 * notice stays put and the Retry button simply becomes available again.
 *
 * On success the reply is APPENDED, after any failure notices, so it always
 * ends the chat: the chat then no longer "ends with a failure", which is what
 * hides the Retry button again. When the plan supersedes an old answer (a
 * failed regeneration), that old answer is removed here - once the
 * replacement exists - so no assistant message is ever duplicated.
 */
export async function performRetry(input: RetryInput): Promise<ChatMessage[]> {
  const reply = await input.request(input.plan.history);

  const kept = input.plan.supersededId
    ? input.messages.filter((message) => message.id !== input.plan.supersededId)
    : input.messages;

  const next = [...kept, reply];

  input.commit(next);

  return next;
}
