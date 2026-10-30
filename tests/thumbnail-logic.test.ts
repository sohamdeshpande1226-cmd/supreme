/**
 * Unit tests for the AI Thumbnail Maker's pure logic.
 *
 * Runs on Node's built-in test runner (no framework, no DOM) against
 * src/components/studio/thumbnailLogic.ts - the same module the client
 * component, POST /api/thumbnail and these tests all share.
 *
 * Focus: the prompt contract, request validation, the quota/billing message
 * (which must explain billing and never name the provider), and the local
 * overlay maths.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  DEFAULT_STYLE_ID,
  IMAGE_QUOTA_MESSAGE,
  MAX_OVERLAY_LENGTH,
  MAX_SUBJECT_LENGTH,
  THUMBNAIL_STYLES,
  buildThumbnailPrompt,
  getStyle,
  isKnownStyle,
  isQuotaDetail,
  overlayFontSize,
  thumbnailFileName,
  validateThumbnailRequest,
} from "../src/components/studio/thumbnailLogic.ts";

// ---------------------------------------------------------------------------
// Styles
// ---------------------------------------------------------------------------

test("styles: ids are unique, stable and every style has a label and hint", () => {
  const ids = THUMBNAIL_STYLES.map((style) => style.id);

  assert.equal(new Set(ids).size, ids.length, "style ids must be unique");
  assert.ok(ids.length >= 4, "the picker should offer several looks");

  for (const style of THUMBNAIL_STYLES) {
    assert.ok(style.label.trim().length > 0, `${style.id} needs a label`);
    assert.ok(style.promptHint.trim().length > 20, `${style.id} needs a real prompt hint`);
  }

  assert.ok(isKnownStyle(DEFAULT_STYLE_ID), "the default style must exist in the list");
  assert.equal(getStyle(DEFAULT_STYLE_ID).id, DEFAULT_STYLE_ID);
});

test("styles: unknown ids fall back to the default instead of throwing", () => {
  assert.equal(isKnownStyle("does-not-exist"), false);
  assert.equal(getStyle("does-not-exist").id, DEFAULT_STYLE_ID);
  assert.equal(getStyle("").id, DEFAULT_STYLE_ID);
});

test("styles: labels and hints never name the AI provider", () => {
  for (const style of THUMBNAIL_STYLES) {
    assert.doesNotMatch(`${style.label} ${style.promptHint}`, /gemini/i);
  }

  assert.doesNotMatch(IMAGE_QUOTA_MESSAGE, /gemini/i);
  assert.doesNotMatch(IMAGE_QUOTA_MESSAGE, /GEMINI_API_KEY/);
});

// ---------------------------------------------------------------------------
// Prompt building
// ---------------------------------------------------------------------------

test("prompt: carries the subject, the chosen style and the 16:9 composition", () => {
  const prompt = buildThumbnailPrompt("I built a robot that cooks breakfast", "neon");

  assert.match(prompt, /I built a robot that cooks breakfast/);
  assert.match(prompt, /16:9/);
  assert.match(prompt, /neon/i, "the chosen style's hint must reach the service");
  assert.match(prompt, /16:9.*about:/, "composition comes before the subject");
});

test("prompt: tells the service to leave lettering out of the image", () => {
  // Titles are drawn locally on the canvas; rendered text in generated
  // images is unreliable, so the prompt must ask for none.
  const prompt = buildThumbnailPrompt("cycling basics", DEFAULT_STYLE_ID);

  assert.match(prompt, /Do not draw any text/);
  assert.match(prompt, /overlaid later/, "space must be reserved for the local title");
});

test("prompt: an unknown style still yields a complete, default-styled prompt", () => {
  const prompt = buildThumbnailPrompt("cooking video", "not-a-style");

  assert.match(prompt, /cooking video/);
  assert.match(prompt, new RegExp(getStyle(DEFAULT_STYLE_ID).promptHint.slice(0, 25)));
});

test("prompt: the subject is capped so a huge paste cannot reach the service", () => {
  const oversized = "a".repeat(MAX_SUBJECT_LENGTH * 3);
  const prompt = buildThumbnailPrompt(oversized, DEFAULT_STYLE_ID);

  assert.ok(prompt.length < MAX_SUBJECT_LENGTH + 400, "prompt must stay bounded");
  assert.ok(!prompt.includes("a".repeat(MAX_SUBJECT_LENGTH + 1)));
});

// ---------------------------------------------------------------------------
// Request validation (runs in POST /api/thumbnail before any API call)
// ---------------------------------------------------------------------------

test("validation: accepts a normal request and applies the style allowlist", () => {
  assert.deepEqual(validateThumbnailRequest({ prompt: "  My video  ", style: "bold" }), {
    ok: true,
    subject: "My video",
    styleId: "bold",
  });
});

test("validation: a missing style falls back to the default", () => {
  const result = validateThumbnailRequest({ prompt: "My video" });

  assert.deepEqual(result, { ok: true, subject: "My video", styleId: DEFAULT_STYLE_ID });

  const nullStyle = validateThumbnailRequest({ prompt: "My video", style: null });
  assert.equal(nullStyle.ok && nullStyle.styleId, DEFAULT_STYLE_ID);
});

test("validation: rejects unknown styles instead of silently substituting", () => {
  const result = validateThumbnailRequest({ prompt: "My video", style: "sunset-mode" });

  assert.deepEqual(result, { ok: false, error: "Unknown style." });
});

test("validation: rejects missing, empty and non-string prompts", () => {
  assert.equal(validateThumbnailRequest(null).ok, false);
  assert.equal(validateThumbnailRequest("hello").ok, false);
  assert.equal(validateThumbnailRequest({}).ok, false);
  assert.equal(validateThumbnailRequest({ prompt: "" }).ok, false);
  assert.equal(validateThumbnailRequest({ prompt: "   " }).ok, false);
  assert.equal(validateThumbnailRequest({ prompt: 42 }).ok, false);
});

test("validation: caps an oversized prompt at the shared maximum", () => {
  const result = validateThumbnailRequest({ prompt: "x".repeat(MAX_SUBJECT_LENGTH * 2) });

  assert.equal(result.ok, true);
  assert.equal(result.ok && result.subject.length, MAX_SUBJECT_LENGTH);
});

// ---------------------------------------------------------------------------
// Quota / billing handling (the live account currently blocks images)
// ---------------------------------------------------------------------------

test("quota: recognises the real rejection the service returns", () => {
  // Trimmed from an actual failed request during verification: a 429 whose
  // body carries RESOURCE_EXHAUSTED and the service's own quota wording.
  const realDetail =
    '{"error":{"code":429,"message":"You exceeded your current quota, please check ' +
    'your plan and billing details.","status":"RESOURCE_EXHAUSTED"}}';

  assert.equal(isQuotaDetail(realDetail), true);
  assert.equal(isQuotaDetail("Quota exceeded for metric: generate_content"), true);
  assert.equal(isQuotaDetail("resource_exhausted"), true);
});

test("quota: ordinary upstream errors are not misreported as billing", () => {
  assert.equal(isQuotaDetail("The image service returned no image."), false);
  assert.equal(isQuotaDetail("connection reset by peer"), false);
  assert.equal(isQuotaDetail(""), false);
});

test("quota: the browser-facing message explains billing and how to unblock", () => {
  assert.match(IMAGE_QUOTA_MESSAGE, /billing/i, "must name the real requirement");
  assert.match(IMAGE_QUOTA_MESSAGE, /enabled/i, "must say what to turn on");
  assert.match(IMAGE_QUOTA_MESSAGE, /never|faked|fake/i, "must promise no fake result");
});

// ---------------------------------------------------------------------------
// Overlay maths and export naming
// ---------------------------------------------------------------------------

test("overlay: font size scales with the image and stays clamped", () => {
  // 1280px wide (common thumbnail width) -> ~96px, the cap.
  assert.equal(overlayFontSize(1280), 96);

  // A tiny image must not get unreadable text.
  assert.equal(overlayFontSize(10), 24);

  // A huge image must not get absurd text either.
  assert.equal(overlayFontSize(100_000), 96);

  // Monotonic within the unscaled range.
  assert.ok(overlayFontSize(800) > overlayFontSize(400));
});

test("download: the export name is a dated .png", () => {
  const name = thumbnailFileName(new Date("2026-10-30T12:00:00.000Z"));

  assert.equal(name, "supreme-ai-thumbnail-2026-10-30.png");
});

test("overlay: the title field cap stays short enough for one line", () => {
  assert.ok(MAX_OVERLAY_LENGTH <= 40, "a thumbnail title must fit the image width");
  assert.ok(MAX_OVERLAY_LENGTH >= 10, "too short to be useful");
});
