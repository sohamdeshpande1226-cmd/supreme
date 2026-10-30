/**
 * Unit tests for the Video Analyzer's pure logic.
 *
 * Runs on Node's built-in test runner (no framework, no DOM) against
 * src/components/studio/videoLogic.ts - the same module the client
 * component, POST /api/video-analyze and these tests all share.
 *
 * Focus: file validation (MP4/WebM, size caps), base64 measurement, the
 * analysis prompt contract (timestamp format, honesty about missing
 * speech, no invented details), the request-envelope validation the server
 * performs before any API call, and the honest quota/unsupported messages -
 * which must stay provider-neutral.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  ANALYSIS_FOCUS,
  DEFAULT_FOCUS_IDS,
  FILE_INPUT_ACCEPT,
  MAX_VIDEO_BYTES,
  MAX_VIDEO_SECONDS,
  VIDEO_MIME_TYPES,
  VIDEO_QUOTA_MESSAGE,
  VIDEO_UNSUPPORTED_MESSAGE,
  approximateBytesFromBase64,
  buildAnalysisPrompt,
  getFocus,
  isBase64Payload,
  isKnownFocus,
  isSupportedVideoMime,
  isUnsupportedDetail,
  isVideoQuotaDetail,
  secondsToTimestamp,
  sizeLimitMessage,
  validateVideoFile,
  validateVideoRequest,
  videoExtension,
} from "../src/components/studio/videoLogic.ts";

// ---------------------------------------------------------------------------
// Focus sections
// ---------------------------------------------------------------------------

test("focus: ids are unique and every section has a label and prompt hint", () => {
  const ids = ANALYSIS_FOCUS.map((focus) => focus.id);

  assert.equal(new Set(ids).size, ids.length, "focus ids must be unique");
  assert.equal(ids.length, 4, "summary, key moments, transcript insights, suggestions");

  for (const focus of ANALYSIS_FOCUS) {
    assert.ok(focus.label.trim().length > 0, `${focus.id} needs a label`);
    assert.ok(focus.promptHint.trim().length > 20, `${focus.id} needs a real hint`);
  }

  for (const id of ids) assert.ok(isKnownFocus(id));
  assert.equal(isKnownFocus("everything"), false);
  assert.equal(getFocus("summary").id, "summary");
  assert.equal(getFocus("does-not-exist").id, ANALYSIS_FOCUS[0]!.id);
});

test("focus: labels and all user-facing messages stay provider-neutral", () => {
  const blob = [
    ...ANALYSIS_FOCUS.flatMap((focus) => [focus.label, focus.promptHint]),
    VIDEO_QUOTA_MESSAGE,
    VIDEO_UNSUPPORTED_MESSAGE,
    sizeLimitMessage(),
    ...FILE_INPUT_ACCEPT.split(","),
  ].join(" ");

  assert.doesNotMatch(blob, /gemini/i);
  assert.doesNotMatch(blob, /GEMINI_API_KEY/);
});

// ---------------------------------------------------------------------------
// File acceptance rules
// ---------------------------------------------------------------------------

test("extension: lower-cased, dot included; no extension -> empty string", () => {
  assert.equal(videoExtension("clip.mp4"), ".mp4");
  assert.equal(videoExtension("CLIP.MP4"), ".mp4");
  assert.equal(videoExtension("clip.webm"), ".webm");
  assert.equal(videoExtension("archive.tar.gz"), ".gz");
  assert.equal(videoExtension("noext"), "");
});

test("mime: accepts mp4/webm, ignores codec parameters, rejects others", () => {
  for (const mime of VIDEO_MIME_TYPES) assert.ok(isSupportedVideoMime(mime));

  assert.ok(isSupportedVideoMime("VIDEO/WEBM"));
  assert.ok(isSupportedVideoMime("video/webm;codecs=vp8"));
  assert.ok(isSupportedVideoMime(" video/mp4 "));

  assert.equal(isSupportedVideoMime("video/avi"), false);
  assert.equal(isSupportedVideoMime("video/quicktime"), false);
  assert.equal(isSupportedVideoMime("video/x-matroska"), false);
});

test("file check: accepts the two supported containers, any case", () => {
  assert.equal(validateVideoFile({ name: "clip.mp4", type: "video/mp4", size: 1024 }).ok, true);
  assert.equal(validateVideoFile({ name: "CLIP.WEBM", type: "video/webm", size: 1024 }).ok, true);
  // Some browsers report an empty type; the extension carries the decision.
  assert.equal(validateVideoFile({ name: "clip.mp4", type: "", size: 1024 }).ok, true);
  assert.equal(validateVideoFile({ name: "clip.mp4", type: null, size: 1024 }).ok, true);
});

test("file check: rejects other containers and mismatched content types", () => {
  assert.equal(validateVideoFile({ name: "clip.avi", type: "video/avi", size: 1024 }).ok, false);
  assert.equal(validateVideoFile({ name: "clip.mov", type: "video/quicktime", size: 1024 }).ok, false);
  assert.equal(validateVideoFile({ name: "clip.mkv", size: 1024 }).ok, false);
  // Correct extension, wrong payload type: still refused.
  assert.equal(validateVideoFile({ name: "clip.mp4", type: "video/x-matroska", size: 1024 }).ok, false);
});

test("file check: enforces the size cap at both ends", () => {
  assert.equal(validateVideoFile({ name: "clip.mp4", type: "video/mp4", size: 0 }).ok, false);
  assert.equal(validateVideoFile({ name: "clip.mp4", type: "video/mp4", size: -5 }).ok, false);
  assert.equal(
    validateVideoFile({ name: "clip.mp4", type: "video/mp4", size: MAX_VIDEO_BYTES }).ok,
    true,
    "exactly at the cap is allowed",
  );
  assert.equal(
    validateVideoFile({ name: "clip.mp4", type: "video/mp4", size: MAX_VIDEO_BYTES + 1 }).ok,
    false,
  );

  const failure = validateVideoFile({
    name: "clip.mp4",
    type: "video/mp4",
    size: MAX_VIDEO_BYTES + 1,
  });
  assert.equal(failure.ok === false && failure.error, sizeLimitMessage());
  assert.match(sizeLimitMessage(), /20 MB/);
});

test("accept list: only mp4 and webm reach the file picker", () => {
  assert.match(FILE_INPUT_ACCEPT, /\.mp4/);
  assert.match(FILE_INPUT_ACCEPT, /\.webm/);
  assert.match(FILE_INPUT_ACCEPT, /video\/mp4/);
  assert.match(FILE_INPUT_ACCEPT, /video\/webm/);
  assert.doesNotMatch(FILE_INPUT_ACCEPT, /avi|mov|mkv/);
});

test("limits: the duration cap is the advertised three minutes", () => {
  assert.equal(MAX_VIDEO_SECONDS, 180);
});

// ---------------------------------------------------------------------------
// base64 maths
// ---------------------------------------------------------------------------

test("base64: decoded size is computed from the payload, never trusted", () => {
  assert.equal(approximateBytesFromBase64("AAAA"), 3);
  assert.equal(approximateBytesFromBase64("AA=="), 1);
  assert.equal(approximateBytesFromBase64("AAAAAA=="), 4);

  assert.equal(isBase64Payload("AAAA"), true);
  assert.equal(isBase64Payload("AA=="), true);
  assert.equal(isBase64Payload("AAA"), false, "length must be a multiple of four");
  assert.equal(isBase64Payload(""), false);
  assert.equal(isBase64Payload("AA A"), false, "no whitespace");
  assert.equal(isBase64Payload("AA\nA"), false);
  assert.equal(isBase64Payload("!!!!"), false);
});

// ---------------------------------------------------------------------------
// Timestamps
// ---------------------------------------------------------------------------

test("timestamps: mm:ss, zero-clamped", () => {
  assert.equal(secondsToTimestamp(0), "00:00");
  assert.equal(secondsToTimestamp(59.9), "00:59");
  assert.equal(secondsToTimestamp(60), "01:00");
  assert.equal(secondsToTimestamp(119), "01:59");
  assert.equal(secondsToTimestamp(75.9), "01:15");
  assert.equal(secondsToTimestamp(3661), "61:01");
  assert.equal(secondsToTimestamp(-4), "00:00");
});

// ---------------------------------------------------------------------------
// Prompt building
// ---------------------------------------------------------------------------

test("prompt: asks only for the selected sections, all labelled", () => {
  const all = buildAnalysisPrompt([...DEFAULT_FOCUS_IDS]);

  for (const focus of ANALYSIS_FOCUS) {
    assert.ok(all.includes(focus.label), `full analysis covers "${focus.label}"`);
  }

  const narrow = buildAnalysisPrompt(["summary"]);
  assert.ok(narrow.includes("Video summary"));
  assert.ok(!narrow.includes("Key moments"), "unselected sections must not be asked for");
});

test("prompt: timestamps are required in mm:ss for key moments", () => {
  const prompt = buildAnalysisPrompt(["key-moments"]);
  assert.match(prompt, /mm:ss/);
});

test("prompt: binds the model to the video and forbids invention", () => {
  const prompt = buildAnalysisPrompt([...DEFAULT_FOCUS_IDS]);

  assert.match(prompt, /ONLY from what actually happens/i);
  assert.match(prompt, /Do not invent/i);
  assert.match(prompt, /under 350 words/, "the answer must stay bounded");
});

test("prompt: the transcript section must admit when there is no speech", () => {
  const withTranscript = buildAnalysisPrompt(["transcript"]);
  assert.match(withTranscript, /no audible speech/i);
  assert.match(withTranscript, /instead of inventing/i);

  const withoutTranscript = buildAnalysisPrompt(["summary"]);
  assert.ok(!/no audible speech/i.test(withoutTranscript));
});

test("prompt: unknown ids are dropped, and an all-unknown set falls back to everything", () => {
  const mixed = buildAnalysisPrompt(["summary", "bogus-id"]);
  assert.ok(mixed.includes("Video summary"));
  assert.ok(!mixed.includes("Key moments"));

  const fallback = buildAnalysisPrompt(["bogus-1", "bogus-2"]);
  for (const focus of ANALYSIS_FOCUS) {
    assert.ok(fallback.includes(focus.label), "all-unknown falls back to the full analysis");
  }
});

// ---------------------------------------------------------------------------
// Request validation (runs in POST /api/video-analyze before any API call)
// ---------------------------------------------------------------------------

const VALID_BODY = {
  fileName: "clip.mp4",
  mimeType: "video/mp4",
  video: "AAAA",
  focus: ["summary"],
};

test("request: accepts a normal request and reports the measured size", () => {
  const result = validateVideoRequest(VALID_BODY);

  assert.equal(result.ok, true);
  assert.equal(result.ok && result.values.sizeBytes, 3, "size comes from the payload");
  assert.equal(result.ok && result.values.fileName, "clip.mp4");
  assert.equal(result.ok && result.values.mimeType, "video/mp4");
  assert.deepEqual(result.ok && result.values.focus, ["summary"]);
});

test("request: a missing focus list defaults to the full analysis", () => {
  const result = validateVideoRequest({ ...VALID_BODY, focus: undefined });

  assert.equal(result.ok, true);
  assert.deepEqual(result.ok && result.values.focus, [...DEFAULT_FOCUS_IDS]);
});

test("request: unknown focus ids are rejected, duplicates collapse", () => {
  const unknown = validateVideoRequest({ ...VALID_BODY, focus: ["summary", "bogus"] });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.ok === false && unknown.error, "Unknown analysis option.");

  const empty = validateVideoRequest({ ...VALID_BODY, focus: [] });
  assert.equal(empty.ok, false, "an empty focus list cannot produce an analysis");

  const notArray = validateVideoRequest({ ...VALID_BODY, focus: "summary" });
  assert.equal(notArray.ok, false);

  const duplicates = validateVideoRequest({
    ...VALID_BODY,
    focus: ["summary", "summary", "suggestions"],
  });
  assert.deepEqual(duplicates.ok && duplicates.values.focus, ["summary", "suggestions"]);
});

test("request: rejects non-object and malformed bodies", () => {
  assert.equal(validateVideoRequest(null).ok, false);
  assert.equal(validateVideoRequest("clip.mp4").ok, false);
  assert.equal(validateVideoRequest({}).ok, false);
  assert.equal(validateVideoRequest({ ...VALID_BODY, fileName: "" }).ok, false);
  assert.equal(validateVideoRequest({ ...VALID_BODY, fileName: "/etc/passwd" }).ok, false);
  assert.equal(validateVideoRequest({ ...VALID_BODY, fileName: "C:\\temp\\clip.mp4" }).ok, false);
  assert.equal(validateVideoRequest({ ...VALID_BODY, mimeType: "video/avi" }).ok, false);
  assert.equal(validateVideoRequest({ ...VALID_BODY, mimeType: 42 }).ok, false);
  assert.equal(validateVideoRequest({ ...VALID_BODY, video: "not base64!" }).ok, false);
  assert.equal(validateVideoRequest({ ...VALID_BODY, video: "" }).ok, false);
  assert.equal(validateVideoRequest({ ...VALID_BODY, video: 1234 }).ok, false);
});

test("request: a payload over the size cap never passes", () => {
  // Base64 that decodes to just over the cap: length chosen from the cap.
  const oversized = "A".repeat(Math.ceil(((MAX_VIDEO_BYTES + 1024) * 4) / 3 / 4) * 4);

  const result = validateVideoRequest({ ...VALID_BODY, video: oversized });

  assert.equal(result.ok, false);
  assert.equal(result.ok === false && result.error, sizeLimitMessage());
});

test("request: an oversized file name is rejected outright", () => {
  const longName = `${"a".repeat(251)}.mp4`;
  assert.equal(longName.length, 255);
  assert.equal(validateVideoRequest({ ...VALID_BODY, fileName: longName }).ok, true);

  const longerName = `${"a".repeat(260)}.mp4`;
  assert.equal(validateVideoRequest({ ...VALID_BODY, fileName: longerName }).ok, false);
});

// ---------------------------------------------------------------------------
// Honest upstream-error classification
// ---------------------------------------------------------------------------

test("quota: reuses the shared quota detection, and never names a provider", () => {
  const realDetail =
    '{"error":{"code":429,"message":"You exceeded your current quota, please check ' +
    'your plan and billing details.","status":"RESOURCE_EXHAUSTED"}}';

  assert.equal(isVideoQuotaDetail(realDetail), true);
  assert.equal(isVideoQuotaDetail("Quota exceeded for metric: generate_content"), true);
  assert.equal(isVideoQuotaDetail("connection reset by peer"), false);

  assert.match(VIDEO_QUOTA_MESSAGE, /rate-limiting|quota/i);
  assert.match(VIDEO_QUOTA_MESSAGE, /no analysis is shown/i, "must promise no stand-in result");
});

test("unsupported: matches the rejection the service actually produced", () => {
  // The exact error seen during the live verification of an unprocessable file.
  assert.equal(isUnsupportedDetail('{"code":13,"message":"The file failed to be processed."}'), true);
  assert.equal(isUnsupportedDetail("The video is corrupt or has no compatible stream"), true);
  assert.equal(isUnsupportedDetail("could not be parsed"), true);
  assert.equal(isUnsupportedDetail("unsupported video format"), true);

  // Generic failures must NOT be blamed on the user's file.
  assert.equal(isUnsupportedDetail("Request contains an invalid argument."), false);
  assert.equal(isUnsupportedDetail("connection reset by peer"), false);
  assert.equal(isUnsupportedDetail(""), false);

  assert.match(VIDEO_UNSUPPORTED_MESSAGE, /could not process/i);
  assert.match(VIDEO_UNSUPPORTED_MESSAGE, /re-export/i, "must tell the user what to do next");
});
