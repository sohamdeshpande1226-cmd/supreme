/**
 * Regression guards for two Voice Mode wiring bugs in ChatApp.tsx.
 *
 * These bugs were argument/order mistakes in JSX prop handlers, not logic
 * errors in a pure module, so they cannot be caught by the logic suites.
 * React rendering needs a DOM test library, which this project deliberately
 * does not ship - so these are SOURCE-CONTRACT tests: they read ChatApp.tsx
 * and pin the exact wiring that was broken. They assert the shape of the
 * code, not runtime behaviour; live behaviour is verified manually.
 *
 * Bug 1 - replay spoke the wrong string:
 *   speechOut.speak(latestReply, `replay-...`)  <- arguments swapped
 *   The signature is speak(id, text), so the panel read the literal
 *   identifier ("replay-12") aloud instead of the reply.
 *
 * Bug 2 - sending from Voice Mode closed the panel:
 *   onSend called handleCloseVoiceMode() first, which stopped the mic,
 *   stopped speech and setVoiceModeOpen(false) - breaking the hands-free
 *   conversation loop on every send.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const CHAT_APP_URL = new URL("../src/components/chat/ChatApp.tsx", import.meta.url);
const source = readFileSync(CHAT_APP_URL, "utf8");

/** Removes comments so prose cannot satisfy an assertion. */
function stripComments(text: string): string {
  return text.replace(/\/\/[^\n]*/g, "");
}

/**
 * Returns the JSX expression inside `prop={...}`, matched by balanced braces,
 * so a handler is found regardless of formatting or where it sits in the file.
 */
function handlerBody(prop: string): string {
  const open = source.indexOf(`${prop}={`);
  assert.notEqual(open, -1, `expected a \`${prop}\` prop in ChatApp.tsx`);

  const start = open + prop.length + 1; // the `{` of the JSX expression container
  assert.equal(source[start], "{", `\`${prop}\` must be followed by {`);

  let depth = 0;
  for (let index = start; index < source.length; index += 1) {
    if (source[index] === "{") depth += 1;
    if (source[index] === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(start + 1, index);
    }
  }

  assert.fail(`unbalanced braces in \`${prop}\` handler`);
}

test("voice replay: onSpeakReply passes (replay id, reply text) to speak", () => {
  const body = stripComments(handlerBody("onSpeakReply")).replace(/\s+/g, " ");

  // speak(id, text): an id that tracks the utterance, then the REPLY itself.
  assert.match(
    body,
    /speechOut\.speak\(`replay-\$\{latestReply\.length\}`,\s*latestReply\)/,
    "onSpeakReply must call speak(replayId, latestReply) - text is the 2nd argument",
  );
});

test("voice replay: the swapped argument bug is nowhere in the file", () => {
  // The bug read the reply first, so `speak(latestReply,` is the bug signature.
  assert.doesNotMatch(
    stripComments(source),
    /speechOut\.speak\(\s*latestReply\s*,/,
    "speak(latestReply, ...) would use the reply as the ID and speak the id",
  );
});

test("voice send: onSend sends WITHOUT closing voice mode", () => {
  const body = stripComments(handlerBody("onSend"));

  assert.match(
    body,
    /handleSend\(/,
    "onSend must actually send the message",
  );
  assert.doesNotMatch(
    body,
    /handleCloseVoiceMode|setVoiceModeOpen/,
    "onSend must not leave voice mode - closing would break the hands-free loop",
  );
});

test("voice send: onSend still releases the microphone before sending", () => {
  const body = stripComments(handlerBody("onSend"));

  // A live recognition session holds the old transcript in its base/final
  // refs and would write the already-sent text back into the cleared draft.
  assert.match(
    body,
    /speechIn\.stop\(\)/,
    "onSend must stop speech recognition so stale results cannot repopulate the draft",
  );
});

test("voice mode: closing the panel still cleans up mic and speech", () => {
  // The cleanup itself must survive - only send was supposed to stop
  // closing the panel, not the close button or the backdrop.
  const open = source.indexOf("function handleCloseVoiceMode()");
  assert.notEqual(open, -1, "handleCloseVoiceMode must still exist");

  const end = source.indexOf("\n  function", open + 1);
  const body = stripComments(source.slice(open, end === -1 ? undefined : end));

  assert.match(body, /speechIn\.stop\(\)/, "closing must release the microphone");
  assert.match(body, /speechOut\.stop\(\)/, "closing must stop any speech");
  assert.match(body, /setVoiceModeOpen\(false\)/, "closing must hide the panel");
});
