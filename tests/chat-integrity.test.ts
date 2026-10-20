/**
 * Regression tests for the three conversation-integrity bugs.
 *
 * Runs on Node's built-in test runner with Node's native TypeScript support,
 * so there is NO test framework to install.
 *
 *   npm test
 *
 * These cover the decision logic only (no DOM, no Gemini, no localStorage),
 * which is why the rules live in src/lib/chat/integrity.ts.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  NEW_CHAT_DRAFT_KEY,
  draftKeyFor,
  dropDraft,
  nextChatAfterDelete,
  planRegeneration,
  regenerateLastReply,
  replaceMessageAt,
  writeDraft,
} from "../src/lib/chat/integrity.ts";
import type { ChatMessage } from "../src/lib/chat/types.ts";

/** Builds a message without needing the real id generator. */
function message(id: string, role: ChatMessage["role"], content = id): ChatMessage {
  return { id, role, content, createdAt: Number(id.replace(/\D/g, "")) || 0 };
}

const CONVERSATION: ChatMessage[] = [
  message("m1", "user"),
  message("m2", "assistant"),
  message("m3", "user"),
  message("m4", "assistant"),
];

// ---------------------------------------------------------------------------
// Bug 1: regenerating must never destroy the previous answer
// ---------------------------------------------------------------------------

test("plan: resends everything before the reply being replaced", () => {
  const plan = planRegeneration(CONVERSATION);

  assert.ok(plan);
  assert.deepEqual(
    plan.history.map((turn) => turn.id),
    ["m1", "m2", "m3"],
  );
  assert.equal(plan.targetId, "m4");
});

test("plan: targets the LAST assistant reply, not an earlier one", () => {
  const withNotice = [...CONVERSATION, message("m5", "notice")];
  const plan = planRegeneration(withNotice);

  assert.ok(plan);
  assert.equal(plan.targetId, "m4");
  assert.equal(plan.history[plan.history.length - 1]?.id, "m3");
});

test("plan: the original array is never mutated", () => {
  const before = CONVERSATION.map((turn) => turn.id);
  planRegeneration(CONVERSATION);

  assert.deepEqual(
    CONVERSATION.map((turn) => turn.id),
    before,
  );
});

test("plan: refuses when there is no reply to replace (chat is only a question)", () => {
  assert.equal(planRegeneration([]), null);
  assert.equal(planRegeneration([message("q1", "user")]), null);
  // A lone assistant reply has no question before it, so there is nothing to
  // regenerate from - and nothing that may be deleted.
  assert.equal(planRegeneration([message("a1", "assistant")]), null);
});

test("regenerate: commits exactly once, after the reply arrives", async () => {
  const commits: ChatMessage[][] = [];

  const next = await regenerateLastReply({
    messages: CONVERSATION,
    request: async (history) => {
      // The request must be asked WITHOUT the old answer...
      assert.deepEqual(
        history.map((turn) => turn.id),
        ["m1", "m2", "m3"],
      );
      // ...and nothing may have been committed yet.
      assert.equal(commits.length, 0);
      return message("r1", "assistant", "fresh answer");
    },
    commit: (messages) => commits.push(messages),
  });

  assert.equal(commits.length, 1);
  assert.deepEqual(
    next.map((turn) => turn.id),
    ["m1", "m2", "m3", "r1"],
  );
  assert.equal(next[3]?.content, "fresh answer");
  // The replaced reply is gone, and the user's message before it survived.
  assert.equal(next.some((turn) => turn.id === "m4"), false);
  assert.equal(next[2]?.id, "m3");
});

test("regenerate: a failed or stopped request commits NOTHING (the old reply survives)", async () => {
  const commits: ChatMessage[][] = [];

  await assert.rejects(
    regenerateLastReply({
      messages: CONVERSATION,
      request: async () => {
        throw new Error("user pressed stop");
      },
      commit: (messages) => commits.push(messages),
    }),
    /user pressed stop/,
  );

  assert.equal(commits.length, 0);
  // The conversation is byte-for-byte the one on screen.
  assert.deepEqual(
    CONVERSATION.map((turn) => turn.id),
    ["m1", "m2", "m3", "m4"],
  );
});

test("regenerate: with nothing to replace it does not request and does not save", async () => {
  const commits: ChatMessage[][] = [];
  let requested = 0;

  const onlyQuestion = [message("q1", "user")];

  const next = await regenerateLastReply({
    messages: onlyQuestion,
    request: async () => {
      requested += 1;
      return message("r1", "assistant");
    },
    commit: (messages) => commits.push(messages),
  });

  assert.equal(requested, 0);
  assert.equal(commits.length, 0);
  assert.deepEqual(next, onlyQuestion);
});

test("replace: swaps in place and returns a NEW array", () => {
  const reply = message("r1", "assistant", "second answer");
  const next = replaceMessageAt(CONVERSATION, "m4", reply);

  assert.notEqual(next, CONVERSATION);
  assert.deepEqual(
    next.map((turn) => turn.id),
    ["m1", "m2", "m3", "r1"],
  );
  // Input untouched - React may still be rendering it.
  assert.equal(CONVERSATION[3]?.id, "m4");
});

test("replace: appends instead of dropping the reply when the old one vanished", () => {
  const reply = message("r1", "assistant", "second answer");
  const next = replaceMessageAt(CONVERSATION, "deleted-elsewhere", reply);

  assert.equal(next.length, CONVERSATION.length + 1);
  assert.equal(next[next.length - 1]?.id, "r1");
});

// ---------------------------------------------------------------------------
// Bug 2: every chat keeps its own draft
// ---------------------------------------------------------------------------

test("drafts: a chat with no id owns the reserved new-chat bucket", () => {
  assert.equal(draftKeyFor(null), NEW_CHAT_DRAFT_KEY);
  assert.equal(draftKeyFor("chat-a"), "chat-a");
});

test("drafts: writing one chat's text leaves every other draft untouched", () => {
  const drafts = writeDraft({ "chat-a": "for A" }, "chat-b", "for B");

  assert.deepEqual(drafts, { "chat-a": "for A", "chat-b": "for B" });
  // The stored object is replaced, not edited in place.
  assert.deepEqual(writeDraft(drafts, "chat-b", "second thought")["chat-a"], "for A");
});

test("drafts: overwriting one chat never bleeds into another", () => {
  let drafts: Record<string, string> = {};

  drafts = writeDraft(drafts, "chat-a", "typing in A");
  drafts = writeDraft(drafts, "chat-b", "typing in B");
  drafts = writeDraft(drafts, "chat-a", "typing in A, continued");

  assert.deepEqual(drafts, {
    "chat-a": "typing in A, continued",
    "chat-b": "typing in B",
  });
});

test("drafts: deleting a chat forgets only that chat's draft", () => {
  const drafts = { "chat-a": "for A", "chat-b": "for B" };
  const next = dropDraft(drafts, "chat-a");

  assert.deepEqual(next, { "chat-b": "for B" });
  assert.deepEqual(drafts, { "chat-a": "for A", "chat-b": "for B" });
});

test("drafts: dropping an unknown draft returns the same object (no wasted render)", () => {
  const drafts = { "chat-a": "for A" };

  assert.equal(dropDraft(drafts, "never-existed"), drafts);
});

// ---------------------------------------------------------------------------
// Bug 3: deleting a chat selects a sensible neighbour
// ---------------------------------------------------------------------------

test("delete: the chat below the deleted one takes over", () => {
  assert.equal(nextChatAfterDelete(["a", "b", "c"], "b"), "c");
  assert.equal(nextChatAfterDelete(["a", "b", "c"], "a"), "b");
});

test("delete: deleting the last chat moves up the list", () => {
  assert.equal(nextChatAfterDelete(["a", "b", "c"], "c"), "b");
});

test("delete: the only chat leaves nothing selected", () => {
  assert.equal(nextChatAfterDelete(["a"], "a"), null);
  assert.equal(nextChatAfterDelete([], "a"), null);
});

test("delete: an unknown id still leaves a usable chat selected", () => {
  assert.equal(nextChatAfterDelete(["a", "b"], "gone"), "a");
});
