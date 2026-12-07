/**
 * Regression tests for the long-chat request dead-end.
 *
 * The bug: the browser sent EVERY non-notice message, but the API route
 * rejects anything over 40 messages. Past that, every send, retry and
 * regenerate in the chat failed forever with "This conversation is too long"
 * - even though the model only ever saw the newest 12 turns.
 *
 * The fix windows requests client-side (src/lib/chat/requestWindow.ts), which
 * every request path shares because all of them call requestAssistantReply.
 * These tests cover the window itself plus its interplay with the retry and
 * regenerate plans from integrity.ts.
 *
 * Runs on Node's built-in test runner - no framework, no DOM, no AI provider.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { planRegeneration, planRetry } from "../src/lib/chat/integrity.ts";
import {
  MAX_HISTORY_MESSAGES,
  buildRequestWindow,
} from "../src/lib/chat/requestWindow.ts";
import type { ChatMessage } from "../src/lib/chat/types.ts";

/** Builds a message without needing the real id generator. */
function message(id: string, role: ChatMessage["role"]): ChatMessage {
  return { id, role, content: `content of ${id}`, createdAt: Number(id.replace(/\D/g, "")) || 0 };
}

/**
 * Builds `pairs` alternating user/assistant turns: m1 user, m2 assistant,
 * m3 user, ... so the chat always starts with a user message, like the app.
 */
function conversation(pairs: number): ChatMessage[] {
  const messages: ChatMessage[] = [];
  for (let index = 1; index <= pairs * 2; index += 1) {
    messages.push(message(`m${index}`, index % 2 === 1 ? "user" : "assistant"));
  }
  return messages;
}

/**
 * Mirrors the validation in src/app/api/chat/route.ts (kept as a security
 * backstop there). If this accepts a window, the real route accepts it too:
 * non-empty, within the 40-message cap, user/assistant roles only, and the
 * conversation starts with a user message.
 *
 * Duplicated here rather than imported because route.ts pulls in server-only
 * modules, which this Node test runner must not load.
 */
function serverWouldAccept(messages: ChatMessage[]): boolean {
  const MAX_MESSAGES = 40;

  if (messages.length === 0 || messages.length > MAX_MESSAGES) return false;

  return messages.every(
    (entry, index) =>
      (entry.role === "user" || entry.role === "assistant") &&
      entry.content.trim().length > 0 &&
      (index > 0 || entry.role === "user"),
  );
}

// ---------------------------------------------------------------------------
// Long histories
// ---------------------------------------------------------------------------

test("long chat: a 51-message history requests only the recent window", () => {
  // 25 question/answer pairs plus the new question = 51 stored messages.
  const newQuestion = message("m51", "user");
  const stored = [...conversation(25), newQuestion];

  const window = buildRequestWindow(stored);

  assert.ok(window.length <= MAX_HISTORY_MESSAGES, "window must stay bounded");
  assert.equal(window.at(-1), newQuestion, "the current request must be kept");
  assert.ok(serverWouldAccept(window), "the API route must accept the window");
});

test("long chat: a history far past the 40-message cap no longer dead-ends", () => {
  // The old client sent all 101 messages here, so the route answered 400 and
  // the chat could never be continued.
  const stored = [...conversation(50), message("m101", "user")];

  const window = buildRequestWindow(stored);

  assert.ok(window.length <= MAX_HISTORY_MESSAGES, "window must stay bounded");
  assert.ok(window.length < 40, "must fit under the server's message cap");
  assert.equal(window.at(-1)!.id, "m101", "the newest question must survive");
  assert.ok(serverWouldAccept(window), "the API route must accept the window");
});

test("long chat: the shared window size stays safely under the server cap", () => {
  // If someone raises MAX_HISTORY_MESSAGES past the route's 40-message
  // backstop, long chats would dead-end again.
  assert.ok(
    MAX_HISTORY_MESSAGES < 40,
    "the shared window must stay under the server's 40-message cap",
  );
});

// ---------------------------------------------------------------------------
// Boundary alignment
// ---------------------------------------------------------------------------

test("alignment: the window starts with a user message", () => {
  // The extra turns shift the newest 12 so they begin with an assistant reply
  // whose question would be missing from the window.
  const oddPrefix = [message("a1", "user"), message("a2", "assistant")];
  const stored = [...conversation(20), ...oddPrefix, message("q", "user")];

  const window = buildRequestWindow(stored);

  assert.equal(window[0]!.role, "user", "the window must open on a user turn");
  assert.equal(window.at(-1)!.id, "q", "the current request must be kept");
  assert.ok(window.length <= MAX_HISTORY_MESSAGES, "alignment must not grow the window");
});

test("alignment: leading assistant turns are dropped, nothing else", () => {
  const stored = [
    message("x1", "assistant"),
    message("x2", "user"),
    message("x3", "assistant"),
    message("x4", "user"),
  ];

  const window = buildRequestWindow(stored);

  assert.deepEqual(
    window.map((entry) => entry.id),
    ["x2", "x3", "x4"],
    "the leading assistant turn is dropped, the rest is untouched",
  );
});

// ---------------------------------------------------------------------------
// Notices
// ---------------------------------------------------------------------------

test("notices: failure notices change nothing about what is sent", () => {
  // The same 13 real turns, once clean and once with three failure notices
  // interleaved. Filtering happens BEFORE windowing, so the notices must not
  // displace a single real turn out of the window.
  const realTurns = [...conversation(6), message("q", "user")];
  const withNotices: ChatMessage[] = [
    ...realTurns.slice(0, 2),
    message("n1", "notice"),
    ...realTurns.slice(2, 12),
    message("n2", "notice"),
    message("n3", "notice"),
    realTurns[12]!,
  ];

  const plain = buildRequestWindow(realTurns);
  const noisy = buildRequestWindow(withNotices);

  assert.deepEqual(
    noisy.map((entry) => entry.id),
    plain.map((entry) => entry.id),
    "notices must not change the request window at all",
  );
  assert.ok(
    noisy.every((entry) => entry.role !== "notice"),
    "the API rejects unknown roles, so no notice may be sent",
  );
  assert.ok(serverWouldAccept(noisy), "the API route must accept the window");
});

// ---------------------------------------------------------------------------
// Retry and regenerate (the other two request paths)
// ---------------------------------------------------------------------------

test("retry: a failed send in a long chat resends a valid window", () => {
  // 50 stored messages, then a question whose request failed (trailing notice).
  const stored = [...conversation(25), message("q", "user"), message("n1", "notice")];

  const plan = planRetry(stored);
  assert.ok(plan, "a trailing notice must plan a retry");

  const window = buildRequestWindow(plan.history);

  assert.equal(window.at(-1)!.id, "q", "the unanswered question must be resent");
  assert.equal(window[0]!.role, "user", "the window must open on a user turn");
  assert.ok(window.length <= MAX_HISTORY_MESSAGES, "window must stay bounded");
  assert.ok(serverWouldAccept(window), "the API route must accept the window");
});

test("retry: a failed regeneration in a long chat resends a valid window", () => {
  // Long chat ending in an answer whose regeneration failed, so a notice
  // trails the assistant reply.
  const stored = [...conversation(25), message("n1", "notice")];

  const plan = planRetry(stored);
  assert.ok(plan, "a notice after an answer must plan a regeneration retry");
  assert.equal(plan.supersededId, "m50", "the old answer is superseded");

  const window = buildRequestWindow(plan.history);

  assert.equal(
    window.at(-1)!.id,
    "m49",
    "the question behind the replaced answer must be resent",
  );
  assert.equal(window[0]!.role, "user", "the window must open on a user turn");
  assert.ok(window.length <= MAX_HISTORY_MESSAGES, "window must stay bounded");
  assert.ok(serverWouldAccept(window), "the API route must accept the window");
});

test("regenerate: regenerating the last reply in a long chat uses a valid window", () => {
  // The chat ends with the answer m50; regenerating it resends everything
  // before it, which is the history the window must trim.
  const stored = conversation(25);

  const plan = planRegeneration(stored);
  assert.ok(plan, "the trailing answer must be regenerable");
  assert.equal(plan.targetId, "m50", "the trailing answer is the target");

  const window = buildRequestWindow(plan.history);

  assert.equal(
    window.at(-1)!.id,
    "m49",
    "the question behind the replaced answer must be resent",
  );
  assert.equal(window.at(-1)!.role, "user", "the request must end on the question");
  assert.equal(window[0]!.role, "user", "the window must open on a user turn");
  assert.ok(window.length <= MAX_HISTORY_MESSAGES, "window must stay bounded");
  assert.ok(serverWouldAccept(window), "the API route must accept the window");
});

// ---------------------------------------------------------------------------
// Small chats must behave exactly as before
// ---------------------------------------------------------------------------

test("small chat: a short history is sent completely unchanged", () => {
  const stored = conversation(2); // 4 messages, already user-aligned

  const window = buildRequestWindow(stored);

  assert.deepEqual(
    window.map((entry) => entry.id),
    ["m1", "m2", "m3", "m4"],
    "a short, aligned chat must pass through untouched",
  );
});

test("windowing never mutates the stored messages", () => {
  const stored = [...conversation(25), message("n1", "notice"), message("q", "user")];
  const snapshot = JSON.stringify(stored);

  buildRequestWindow(stored);

  assert.equal(JSON.stringify(stored), snapshot, "the input array must not change");
});
