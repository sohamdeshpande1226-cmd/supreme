/**
 * Regression tests preventing the provider name from leaking back into
 * public-facing product UI.
 *
 * The bug: the product must not reveal which AI model/provider powers it,
 * but "Gemini" appeared in 5 static UI strings AND in 3 server error messages
 * that route.ts forwards to the browser verbatim (502/503), so even a plain
 * failed request named the provider in the chat's failure notice.
 *
 * These are source-contract tests (no DOM library in this project, by
 * design): they read the sources and pin what may appear. They assert the
 * shape of the code, not runtime rendering.
 *
 * Run on Node's built-in test runner - no framework, no DOM, no Gemini.
 */

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

/** Project root, derived from this test file's location (works on Windows). */
const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** Reads a project file as text. */
function read(relativePath: string): string {
  return readFileSync(path.join(ROOT, relativePath), "utf8");
}

/** Every .ts/.tsx source under a directory, recursively. */
function sourceFiles(relativeDir: string): string[] {
  const dir = path.join(ROOT, relativeDir);
  const found: string[] = [];

  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);

    if (entry.isDirectory()) {
      found.push(...sourceFiles(path.join(relativeDir, entry.name)));
    } else if (/\.tsx?$/.test(entry.name)) {
      found.push(full);
    }
  }

  return found;
}

/**
 * Extracts the string literal passed to `new GeminiUpstreamError("...")` or
 * `new GeminiConfigurationError("...")` - the only error messages these
 * classes carry, and the ones route.ts forwards to the browser on 502/503.
 */
function thrownErrorMessages(source: string): string[] {
  const pattern = /new Gemini(?:Upstream|Configuration)Error\(\s*"([^"]*)"/g;
  const messages: string[] = [];

  for (const match of source.matchAll(pattern)) {
    messages.push(match[1]!);
  }

  return messages;
}

// ---------------------------------------------------------------------------
// 1. Static UI strings
// ---------------------------------------------------------------------------

test("components: no source under src/components names the provider", () => {
  const files = sourceFiles("src/components");

  assert.ok(files.length > 0, "expected to find component sources");

  const offenders = files.filter((file) => /gemini/i.test(readFileSync(file, "utf8")));

  assert.deepEqual(
    offenders,
    [],
    "public-facing components must not contain the provider name in any case",
  );
});

test("voice mode: the speech-privacy disclosure to Google stays (requirement)", VoiceModeDisclosureTest);

function VoiceModeDisclosureTest() {
  // Speech recognition is a browser feature that genuinely sends audio to
  // Google; that disclosure is about WHERE AUDIO GOES, not which AI model
  // powers the app, so it must NOT be neutralised.
  const voiceMode = read("src/components/chat/VoiceMode.tsx");

  assert.match(
    voiceMode,
    /sent to Google to be/,
    "the speech-privacy disclosure must remain (it is not an AI-model label)",
  );
}

// ---------------------------------------------------------------------------
// 2. Server error messages that reach the browser
// ---------------------------------------------------------------------------

test("gemini.ts: no browser-visible error message names the provider", () => {
  const messages = thrownErrorMessages(read("src/lib/ai/gemini.ts"));

  // All three messages that reach the browser via route.ts 502/503.
  assert.ok(messages.length >= 3, "expected the three known error messages");

  const offenders = messages.filter((message) => /gemini/i.test(message));

  assert.deepEqual(
    offenders,
    [],
    "error messages are forwarded verbatim to the browser; keep them provider-neutral",
  );
});

test("gemini.ts: no browser-visible error message names the env variable", () => {
  const messages = thrownErrorMessages(read("src/lib/ai/gemini.ts"));

  const offenders = messages.filter((message) => /GEMINI_API_KEY/.test(message));

  assert.deepEqual(
    offenders,
    [],
    "the env-variable name must not be handed to the browser",
  );
});

test("gemini.ts: browser-visible errors stay actionable", () => {
  const messages = thrownErrorMessages(read("src/lib/ai/gemini.ts"));

  // The configuration error must still tell the developer how to fix it.
  assert.ok(
    messages.some((message) => /\.env\.local/.test(message) && /restart the dev server/.test(message)),
    "the missing-key error must keep its actionable setup instruction",
  );

  // The upstream error must still say what happened and what to do.
  assert.ok(
    messages.some((message) => /could not reach/.test(message) && /try again/i.test(message)),
    "the upstream error must keep its reassurance and retry instruction",
  );
});

// ---------------------------------------------------------------------------
// 3. The fix must not have disturbed anything else
// ---------------------------------------------------------------------------

test("gemini.ts: server-only integration is untouched", () => {
  const source = read("src/lib/ai/gemini.ts");

  assert.match(source, /import "server-only";/, "the server-only guard must remain");
  assert.match(source, /new GoogleGenAI\(/, "the Gemini client must still be constructed");
  assert.match(source, /process\.env\.GEMINI_API_KEY/, "the key must still be read server-side");
  assert.match(source, /export class GeminiConfigurationError/, "server-only identifiers stay");
  assert.match(source, /export class GeminiUpstreamError/, "server-only identifiers stay");
});

test("route.ts: 502/503 error forwarding is untouched", () => {
  const source = read("src/app/api/chat/route.ts");

  assert.match(
    source,
    /error instanceof GeminiConfigurationError/,
    "the 503 branch must still recognise the configuration error",
  );
  assert.match(source, /status: 503/, "the 503 status must remain");
  assert.match(
    source,
    /error instanceof GeminiUpstreamError/,
    "the 502 branch must still recognise the upstream error",
  );
  assert.match(source, /status: 502/, "the 502 status must remain");
});

test("models.ts: model ids and labels are untouched", () => {
  const source = read("src/lib/ai/models.ts");

  // Ids are never rendered (the UI shows neutral labels), so they keep their
  // real names; this pins that the fix did not rename them.
  assert.match(source, /id: "gemini-3\.5-flash-lite"/, "model ids must stay real");
  assert.match(source, /label: "Flash Lite"/, "labels must stay neutral");
});
