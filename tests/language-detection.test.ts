/**
 * Focused unit tests for language detection and response-language directives.
 *
 * This module is the only part of Supreme AI that decides how the reply
 * language is steered, and until now it had zero tests. The suite pins:
 *
 *   - script detection for Hindi, Marathi, English and Hinglish input
 *   - the switch-request detector, including the two known defects:
 *
 *       1. " jawab" (leading space) in the alternation was dead in its most
 *          common positions: `\b` followed by a space only matches after a
 *          preceding word character, so "jawab do" at a sentence start or
 *          after punctuation never matched.
 *       2. "samadha" is not a word; the Hinglish imperative is "samjha",
 *          so the branch matched no real user text ever.
 *
 *   - resolveLanguageDirective's four sources (switch-request, current-
 *     message, conversation, default) and the instruction text they produce.
 *
 * By design the module never names languages (see language.ts header); the
 * Hindi/Marathi tests therefore assert script-level behaviour, and language
 * identity is left to the model, as documented.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  analyseScript,
  looksLikeLanguageSwitchRequest,
  resolveLanguageDirective,
} from "../src/lib/ai/language.ts";

// ---------------------------------------------------------------------------
// Script detection
// ---------------------------------------------------------------------------

test("script: Hindi in Devanagari is detected as Devanagari, not romanised", () => {
  const profile = analyseScript("मुझे इसका मतलब समझाइए");

  assert.equal(profile.dominant, "devanagari");
  assert.equal(profile.isRomanised, false);
  assert.equal(profile.isMixed, false);
  assert.ok(profile.letterCount > 5);
});

test("script: Marathi in Devanagari is detected at script level", () => {
  // Marathi uses Devanagari; the module pins the writing system only and
  // deliberately leaves language naming to the model.
  const profile = analyseScript("मला मराठीत सांगा काय झालं ते");

  assert.equal(profile.dominant, "devanagari");
  assert.equal(profile.isRomanised, false);
});

test("script: English is Latin and romanised", () => {
  const profile = analyseScript("Tell me three interesting facts about space");

  assert.equal(profile.dominant, "latin");
  assert.equal(profile.isRomanised, true);
  assert.equal(profile.isMixed, false);
});

test("script: Hinglish in Roman letters is Latin-dominant", () => {
  const profile = analyseScript("mujhe hindi me batao na yaar");

  assert.equal(profile.dominant, "latin");
  assert.equal(profile.isRomanised, true);
});

test("script: code-switching between Devanagari and Latin is flagged mixed", () => {
  const profile = analyseScript("मैं Python सीखना चाहता हूँ");

  assert.equal(profile.dominant, "devanagari");
  assert.equal(profile.isMixed, true);
  // By design `secondary` only ever names a NON-Latin script (see the
  // ScriptProfile docs), so Latin code-switching shows up via isMixed.
  assert.equal(profile.latinRatio > 0.2, true);
});

test("script: no letters at all yields a null profile", () => {
  const profile = analyseScript("12345 !!! ???");

  assert.equal(profile.dominant, null);
  assert.equal(profile.letterCount, 0);
});

// ---------------------------------------------------------------------------
// Switch-request detection
// ---------------------------------------------------------------------------

test("switch: English phrasing is detected", () => {
  assert.equal(looksLikeLanguageSwitchRequest("Reply in Hindi"), true);
});

test("switch: Devanagari phrasing is detected", () => {
  assert.equal(looksLikeLanguageSwitchRequest("मुझे हिंदी में उत्तर दो"), true);
});

test("switch: Hinglish phrasing with a trailing locator is detected", () => {
  assert.equal(looksLikeLanguageSwitchRequest("batao mujhe hindi me"), true);
});

test('switch: "jawab" at a sentence start is detected (leading-space defect)', () => {
  // Pre-fix this failed: the alternation was " jawab" with a leading space,
  // and `\b` followed by a space only matches after a word character, so a
  // message that STARTS with "jawab" could never match the branch.
  assert.equal(looksLikeLanguageSwitchRequest("jawab hindi me do"), true);
});

test('switch: "mera jawab ..." keeps matching (no regression)', () => {
  // This phrasing matched even before the fix, because a word character
  // precedes the space. It must keep matching afterwards. ("do" is not one
  // of the locator words, hence the trailing "me".)
  assert.equal(looksLikeLanguageSwitchRequest("mera jawab hindi me do"), true);
});

test('switch: "samjha ... me" is detected (the "samadha" typo defect)', () => {
  // Pre-fix the list contained "samadha", which is not a word, so no real
  // Hinglish phrasing could ever match this branch.
  assert.equal(looksLikeLanguageSwitchRequest("samjha mujhe hindi me"), true);
});

test("switch: ordinary conversation is not misdetected", () => {
  assert.equal(looksLikeLanguageSwitchRequest("I like apples and oranges"), false);
  assert.equal(looksLikeLanguageSwitchRequest("kal mausam kaisa rahega"), false);
});

test("source: the switch list carries the real words, not the typos", () => {
  const source = readFileSync(new URL("../src/lib/ai/language.ts", import.meta.url), "utf8");
  const line = source
    .split("\n")
    .find((text) => text.includes("reply|answer|respond|speak"));

  assert.ok(line, "expected to find the Latin switch-request pattern");

  assert.match(line, /\bjawab\b/, '"jawab" must appear as a whole word');
  assert.doesNotMatch(line, / jawab\)/, 'the dead " jawab" branch must be gone');
  assert.match(line, /\bsamjha\b/, 'the real word "samjha" must be listed');
  assert.doesNotMatch(line, /samadha/, 'the non-word "samadha" must be gone');
});

// ---------------------------------------------------------------------------
// Directive resolution
// ---------------------------------------------------------------------------

test("directive: an explicit switch request wins over everything", () => {
  const result = resolveLanguageDirective([
    { role: "user", content: "मुझे भारत के बारे में विस्तार से बताइए" },
    { role: "assistant", content: "भारत के बारे में..." },
    { role: "user", content: "Reply in Marathi" },
  ]);

  assert.equal(result.source, "switch-request");
  assert.match(result.instruction, /explicitly asking you to change language/);
});

test("directive: a substantial Devanagari message drives the reply language", () => {
  // Deliberately avoids switch vocabulary ("बताइए" & co. are recognised
  // switch phrasings and would win priority 1).
  const result = resolveLanguageDirective([
    { role: "user", content: "भारत के बारे में विस्तार से जानकारी दो" },
  ]);

  assert.equal(result.source, "current-message");
  assert.match(result.instruction, /writes in Devanagari script/);
});

test("directive: a substantial Hinglish message asks for Roman-script mirroring", () => {
  const result = resolveLanguageDirective([
    { role: "user", content: "mujhe hindi me batao ki delhi kab bana" },
  ]);

  assert.equal(result.source, "current-message");
  assert.match(result.instruction, /Roman \(Latin\) letters/);
});

test("directive: a short reply keeps the conversation's language", () => {
  const result = resolveLanguageDirective([
    { role: "user", content: "मुझे भारत के बारे में विस्तार से बताइए" },
    { role: "assistant", content: "भारत एक विशाल देश है।" },
    { role: "user", content: "thanks" },
  ]);

  assert.equal(result.source, "conversation");
  assert.equal(result.profile?.dominant, "devanagari");
  assert.match(result.instruction, /writes in Devanagari script/);
});

test("directive: a bare first turn falls back to the default rules", () => {
  const result = resolveLanguageDirective([{ role: "user", content: "ok" }]);

  assert.equal(result.source, "default");
  assert.match(result.instruction, /LANGUAGE RULES:/);
});

test("directive: only assistant turns still produce the default rules", () => {
  const result = resolveLanguageDirective([
    { role: "assistant", content: "Hello! How can I help?" },
  ]);

  assert.equal(result.source, "default");
});

test("directive: every source still tells the model to mirror language", () => {
  // The base contract: whatever path was taken, the model is told not to
  // switch languages on its own.
  const cases = [
    [{ role: "user", content: "switch to English please" }],
    [{ role: "user", content: "मला मराठीत सांगा हे काय आहे" }],
    [
      { role: "user", content: "पिछला सवाल हिंदी में था" },
      { role: "user", content: "aur" },
    ],
    [{ role: "user", content: "hm" }],
  ];

  for (const messages of cases) {
    const result = resolveLanguageDirective(messages);
    assert.match(result.instruction, /do not switch languages on your own/i);
  }
});
