/**
 * Tests for the AI Content Writer's request building.
 *
 * These are the contracts that make the tool honest:
 *   - every option the UI promises is really offered;
 *   - every brief carries the settings the user picked;
 *   - the request survives the server's message cap and the client's
 *     request window, so a generate can never fail for a structural reason;
 *   - a regeneration EXTENDS the previous request instead of replacing it,
 *     and never mutates what the caller is holding;
 *   - nothing here names the AI provider (same rule as the product UI).
 *
 * Run on Node's built-in test runner - no framework, no DOM, no network.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  CONTENT_LANGUAGES,
  CONTENT_TYPES,
  DEFAULT_OPTIONS,
  LENGTHS,
  MAX_CONTENT_LENGTH,
  MAX_TOPIC_LENGTH,
  TONES,
  buildGenerateBrief,
  buildGenerateRequest,
  buildImproveBrief,
  buildImproveRequest,
  buildRegenerateBrief,
  buildRegenerateRequest,
  contentFileName,
  copyText,
  type WriterOptions,
} from "../src/components/studio/contentWriterLogic.ts";
import { buildRequestWindow } from "../src/lib/chat/requestWindow.ts";
import { resolveLanguageDirective } from "../src/lib/ai/language.ts";

/** MAX_MESSAGE_LENGTH in src/app/api/chat/route.ts (server-side cap). */
const SERVER_MAX_MESSAGE_LENGTH = 8_000;

/** Worst case for the brief: the longest options and the longest input. */
const LONGEST_OPTIONS: WriterOptions = {
  contentType: "youtube-script",
  tone: "professional",
  language: "hinglish",
  length: "long",
};

// ---------------------------------------------------------------------------
// The options the UI promises
// ---------------------------------------------------------------------------

test("options: the five required content types are offered", () => {
  assert.deepEqual(
    CONTENT_TYPES.map((option) => option.id),
    ["youtube-script", "instagram-caption", "reel-script", "blog", "social-post"],
  );
});

test("options: the four required tones are offered", () => {
  assert.deepEqual(
    TONES.map((option) => option.label),
    ["Professional", "Friendly", "Funny", "Educational"],
  );
});

test("options: Hindi, English and Hinglish are offered", () => {
  const labels = CONTENT_LANGUAGES.map((option) => option.label);

  assert.ok(labels.includes("Hindi"), "Hindi must be offered");
  assert.ok(labels.includes("English"), "English must be offered");
  assert.ok(labels.includes("Hinglish"), "Hinglish must be offered");
});

test("options: short, medium and long are offered", () => {
  assert.deepEqual(
    LENGTHS.map((option) => option.id),
    ["short", "medium", "long"],
  );
});

test("options: every default id resolves to a real option", () => {
  assert.ok(CONTENT_TYPES.some((option) => option.id === DEFAULT_OPTIONS.contentType));
  assert.ok(TONES.some((option) => option.id === DEFAULT_OPTIONS.tone));
  assert.ok(CONTENT_LANGUAGES.some((option) => option.id === DEFAULT_OPTIONS.language));
  assert.ok(LENGTHS.some((option) => option.id === DEFAULT_OPTIONS.length));
});

// ---------------------------------------------------------------------------
// The briefs
// ---------------------------------------------------------------------------

test("brief: generation carries the topic and every selected setting", () => {
  const brief = buildGenerateBrief(
    { contentType: "blog", tone: "educational", language: "hi", length: "long" },
    "  benefits of morning walks  ",
  );

  assert.match(brief, /Write a Blog on the topic below\./, "the content type is used");
  assert.match(brief, /benefits of morning walks/, "the topic travels trimmed");
  assert.match(brief, /- Tone: Educational\./, "the tone is stated");
  assert.match(brief, /- Length: full depth/, "the length is stated");
  assert.match(
    brief,
    /- Write the entire content in Hindi \(Devanagari script\)\./,
    "the language is stated, script included",
  );
});

test("brief: the language line is phrased so the backend can act on it", () => {
  // The backend detects an explicit "write ... in <language>" request and
  // tells the model to comply; a bare label would be left to guesswork.
  const cases: ReadonlyArray<readonly [string, string]> = [
    ["hi", "Hindi"],
    ["hinglish", "Hinglish"],
    ["mr", "Marathi"],
    ["en", "English"],
  ];

  for (const [id, label] of cases) {
    const brief = buildGenerateBrief({ ...DEFAULT_OPTIONS, language: id }, "topic");

    assert.match(
      brief,
      new RegExp(`Write the entire content in ${label}\\b`),
      `${label} must appear as an explicit instruction`,
    );
  }
});

test("brief: the script is named for languages that would come back in Latin letters", () => {
  // Verified in the browser: "Write the entire content in Hindi" alone once
  // produced Roman-letter Hinglish, because an English brief invites the
  // English alphabet. Naming the script is what settles it.
  const hindi = buildGenerateBrief({ ...DEFAULT_OPTIONS, language: "hi" }, "topic");
  const hinglish = buildGenerateBrief({ ...DEFAULT_OPTIONS, language: "hinglish" }, "topic");
  const english = buildGenerateBrief({ ...DEFAULT_OPTIONS, language: "en" }, "topic");

  assert.match(hindi, /in Hindi \(Devanagari script\)\./);
  assert.match(hinglish, /in Hinglish \(Roman letters\)\./);
  assert.doesNotMatch(english, /English \(/, "English needs no script hint");
});

test("backend: every language brief still reads as an explicit language request", () => {
  // The parenthetical must not break the detection that makes the backend
  // tell the model to comply instead of guessing.
  for (const id of ["hi", "hinglish", "mr", "ta", "en"]) {
    const request = buildGenerateRequest({ ...DEFAULT_OPTIONS, language: id }, "topic");

    assert.equal(
      resolveLanguageDirective(request).source,
      "switch-request",
      `${id} must be treated as an explicit request`,
    );
  }
});

test("brief: output rules forbid markdown tables and HTML", () => {
  const brief = buildGenerateBrief(DEFAULT_OPTIONS, "topic");

  assert.match(brief, /No markdown tables and no HTML/);
  assert.match(brief, /Return only the finished content/);
});

test("improve: the user's content travels inside the brief, delimited", () => {
  const source = "my caption with \"quotes\" and a #hashtag";
  const brief = buildImproveBrief(DEFAULT_OPTIONS, source);

  assert.match(brief, /Improve the content below\./);
  assert.ok(brief.includes(`"""\n${source}\n"""`), "the content is quoted verbatim");
  assert.match(
    brief,
    /do not add information that is not there/,
    "improving must not invent facts",
  );
});

test("regenerate: the request is extended, and the input is never mutated", () => {
  const history = buildGenerateRequest(DEFAULT_OPTIONS, "a topic");
  const snapshot = history.map((message) => ({ ...message }));

  const request = buildRegenerateRequest(LONGEST_OPTIONS, history, "the first version");

  assert.deepEqual(history, snapshot, "the stored history must not change");

  assert.equal(request.length, history.length + 2, "reply plus one new instruction");
  assert.equal(request[history.length]?.role, "assistant", "the old version is included");
  assert.equal(request[history.length + 1]?.role, "user", "the ask is the last turn");
  assert.match(
    request[request.length - 1]?.content ?? "",
    /completely different version/,
    "a regeneration must actually differ",
  );
});

// ---------------------------------------------------------------------------
// Structural contracts with the backend
// ---------------------------------------------------------------------------

test("request: a fresh generate starts with a user message", () => {
  // route.ts rejects a conversation that does not open with a user turn.
  const request = buildGenerateRequest(DEFAULT_OPTIONS, "hello");

  assert.equal(request[0]?.role, "user");
  assert.equal(request.length, 1);
});

test("request: improve also starts with a user message", () => {
  const request = buildImproveRequest(DEFAULT_OPTIONS, "some text to improve");

  assert.equal(request[0]?.role, "user");
  assert.equal(request.length, 1);
});

test("limits: the worst-case brief stays inside the server's message cap", () => {
  const improve = buildImproveBrief(LONGEST_OPTIONS, "x".repeat(MAX_CONTENT_LENGTH));
  const generate = buildGenerateBrief(LONGEST_OPTIONS, "x".repeat(MAX_TOPIC_LENGTH));

  assert.ok(
    improve.length <= SERVER_MAX_MESSAGE_LENGTH,
    `improve brief is ${improve.length} chars, over the ${SERVER_MAX_MESSAGE_LENGTH} cap`,
  );
  assert.ok(
    generate.length <= SERVER_MAX_MESSAGE_LENGTH,
    `generate brief is ${generate.length} chars, over the ${SERVER_MAX_MESSAGE_LENGTH} cap`,
  );
});

test("window: a content-writer request survives the client request window", () => {
  const generate = buildGenerateRequest(DEFAULT_OPTIONS, "a topic");
  const improve = buildImproveRequest(DEFAULT_OPTIONS, "x".repeat(MAX_CONTENT_LENGTH));
  const regenerate = buildRegenerateRequest(
    DEFAULT_OPTIONS,
    generate,
    "the first version",
  );

  // Nothing may be trimmed: a dropped turn would silently change what the
  // model is asked to write.
  assert.equal(buildRequestWindow(generate).length, generate.length);
  assert.equal(buildRequestWindow(improve).length, improve.length);
  assert.equal(buildRequestWindow(regenerate).length, regenerate.length);
});

test("download: the file name is a dated .txt", () => {
  const name = contentFileName(new Date("2026-10-29T12:00:00.000Z"));

  assert.equal(name, "supreme-ai-content-2026-10-29.txt");
});

// ---------------------------------------------------------------------------
// Copy to clipboard
// ---------------------------------------------------------------------------

test("copy: writes the complete content through the Clipboard API", async () => {
  const content = "line one\nline two\nline three";

  let written = "";
  const outcome = await copyText(content, {
    writeText: async (text) => {
      written = text;
    },
  });

  assert.equal(outcome, "copied");
  assert.equal(written, content, "every line must reach the clipboard");
});

test("copy: falls back to the legacy command when the Clipboard API rejects", async () => {
  const content = "the full generated content";

  let legacyWritten = "";
  const outcome = await copyText(content, {
    writeText: async () => {
      throw new Error("NotAllowedError: permission denied");
    },
    execCopy: (text) => {
      legacyWritten = text;
      return true;
    },
  });

  assert.equal(outcome, "copied", "a rejected write must not fail the copy");
  assert.equal(legacyWritten, content, "the fallback must copy everything");
});

test("copy: skips the Clipboard API when the origin has none", async () => {
  // A plain-IP http:// URL is not a secure context, so the Clipboard API is
  // absent - the button must still work through the legacy path.
  const outcome = await copyText("content", {
    execCopy: () => true,
  });

  assert.equal(outcome, "copied");
});

test("copy: reports failure only when every path has failed", async () => {
  const denied = await copyText("content", {
    writeText: async () => {
      throw new Error("denied");
    },
    execCopy: () => false,
  });
  const noCapabilities = await copyText("content");
  const throwing = await copyText("content", {
    execCopy: () => {
      throw new Error("unsupported");
    },
  });

  // The button must never claim success it did not get.
  assert.equal(denied, "failed");
  assert.equal(noCapabilities, "failed");
  assert.equal(throwing, "failed");
});

test("provider: no option label or brief names the AI provider", () => {
  const labels = [...CONTENT_TYPES, ...TONES, ...CONTENT_LANGUAGES, ...LENGTHS]
    .map((option) => option.label)
    .join(" ");

  const briefs = [
    buildGenerateBrief(DEFAULT_OPTIONS, "topic"),
    buildImproveBrief(DEFAULT_OPTIONS, "content"),
    buildRegenerateBrief(DEFAULT_OPTIONS),
  ].join(" ");

  assert.equal(/gemini/i.test(`${labels} ${briefs}`), false);
});
