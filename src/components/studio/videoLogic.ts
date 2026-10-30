/**
 * Pure logic for the Video Analyzer.
 *
 * No React, no DOM, no network, no secrets - imported by the client
 * component, by POST /api/video-analyze and by the unit tests, so every
 * decision it makes is shared by all three and pinned in tests.
 *
 * Everything here is provider-neutral: no service is named, because this file
 * lives under src/components (which the provider-name leak test scans) and
 * because strings from it can reach the browser.
 */

import { isQuotaDetail } from "./thumbnailLogic.ts";

// Re-exported so the video module has one import site for shared predicates.
export { isQuotaDetail };

/** What the analysis should cover. One checkbox per option in the tool. */
export interface AnalysisFocus {
  /** Stable id, sent to the server and re-checked there. */
  id: string;
  /** UI label. Neutral wording only. */
  label: string;
  /** How the section is asked for in the prompt. */
  promptHint: string;
}

export const ANALYSIS_FOCUS: readonly AnalysisFocus[] = [
  {
    id: "summary",
    label: "Video summary",
    promptHint:
      "a concise summary of what the video is about and how it flows from start to finish",
  },
  {
    id: "key-moments",
    label: "Key moments with timestamps",
    promptHint:
      "the most important moments of the video as a list, each with its timestamp in mm:ss format",
  },
  {
    id: "transcript",
    label: "Spoken-content insights",
    promptHint:
      "insights from the spoken content - the main points and any notable phrases. If the video has no audible speech, say so plainly instead of inventing words",
  },
  {
    id: "suggestions",
    label: "Improvement suggestions",
    promptHint:
      "concrete improvement suggestions for pacing, clarity, structure and engagement, based only on what actually happens in the video",
  },
];

/** Everything is analysed unless the user narrows it down. */
export const DEFAULT_FOCUS_IDS: readonly string[] = ANALYSIS_FOCUS.map((focus) => focus.id);

/** Video containers this app accepts. */
export const VIDEO_MIME_TYPES = ["video/mp4", "video/webm"] as const;

/** File extensions accepted, matched case-insensitively. */
export const VIDEO_EXTENSIONS = [".mp4", ".webm"] as const;

/** Largest video the endpoint accepts. Bigger files never reach the model. */
export const MAX_VIDEO_BYTES = 20 * 1024 * 1024;

/** Longest clip the tool offers, checked in the browser before sending. */
export const MAX_VIDEO_SECONDS = 180;

/** `accept` attribute for the file input. */
export const FILE_INPUT_ACCEPT = ".mp4,.webm,video/mp4,video/webm";

/** True only for a focus id the picker offers. */
export function isKnownFocus(id: string): boolean {
  return ANALYSIS_FOCUS.some((focus) => focus.id === id);
}

/** Resolves a focus id; falls back to the first section instead of throwing. */
export function getFocus(id: string): AnalysisFocus {
  return ANALYSIS_FOCUS.find((focus) => focus.id === id) ?? ANALYSIS_FOCUS[0]!;
}

/** Lower-case extension of a file name, including the dot. */
export function videoExtension(name: string): string {
  const index = name.lastIndexOf(".");
  return index === -1 ? "" : name.slice(index).toLowerCase();
}

/** True for a MIME type this app accepts (parameters such as "; codecs" ignored). */
export function isSupportedVideoMime(mime: string): boolean {
  const base = mime.split(";")[0]!.trim().toLowerCase();
  return (VIDEO_MIME_TYPES as readonly string[]).includes(base);
}

export interface VideoFileFacts {
  name: string;
  type?: string | null;
  size: number;
}

export type VideoFileValidation = { ok: true } | { ok: false; error: string };

/**
 * First-line check in the browser, before a video is read into memory.
 * The server re-checks everything from the request envelope.
 */
export function validateVideoFile(file: VideoFileFacts): VideoFileValidation {
  if (!VIDEO_EXTENSIONS.includes(videoExtension(file.name) as ".mp4" | ".webm")) {
    return { ok: false, error: "Choose an MP4 (.mp4) or WebM (.webm) video." };
  }

  if (typeof file.type === "string" && file.type.length > 0 && !isSupportedVideoMime(file.type)) {
    return { ok: false, error: "That file is not an MP4 or WebM video." };
  }

  if (!Number.isFinite(file.size) || file.size <= 0) {
    return { ok: false, error: "That file looks empty." };
  }

  if (file.size > MAX_VIDEO_BYTES) {
    return { ok: false, error: sizeLimitMessage() };
  }

  return { ok: true };
}

/** Shared wording for the size limit, used by the browser and the server. */
export function sizeLimitMessage(): string {
  return `Videos must be ${Math.floor(MAX_VIDEO_BYTES / (1024 * 1024))} MB or smaller.`;
}

/** mm:ss for a duration in seconds, e.g. 75.9 -> "01:15". Clamped at zero. */
export function secondsToTimestamp(totalSeconds: number): string {
  const whole = Math.max(0, Math.floor(totalSeconds));
  const minutes = Math.floor(whole / 60);
  const seconds = whole % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

/**
 * Builds the full analysis prompt from the selected sections.
 *
 * The model is bound to the video itself: no invented details, and an honest
 * "no speech" answer when a transcript-style section cannot be answered.
 */
export function buildAnalysisPrompt(focusIds: readonly string[]): string {
  const chosen = focusIds.filter(isKnownFocus);
  const sections = (chosen.length > 0 ? chosen : DEFAULT_FOCUS_IDS).map(getFocus);

  const numbered = sections.map(
    (focus, index) => `${index + 1}. ${focus.label}: ${focus.promptHint}.`,
  );

  return [
    "Watch this video carefully and answer ONLY from what actually happens in it.",
    "Do not invent details, scenes, words or people that are not in the video.",
    ...numbered,
    "Keep the whole answer under 350 words. Use plain text with short lines.",
  ].join(" ");
}

/**
 * Approximate decoded size of a base64 string, in bytes, without allocating
 * the decoded buffer. Validated charset means a later decode cannot produce
 * more than this.
 */
export function approximateBytesFromBase64(base64: string): number {
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  return Math.floor((base64.length / 4) * 3) - padding;
}

/** True only for a syntactically valid base64 payload (no whitespace). */
export function isBase64Payload(text: string): boolean {
  return text.length > 0 && text.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(text);
}

export interface VideoRequestValues {
  fileName: string;
  mimeType: string;
  /** Decoded size, computed from the payload - never from a client claim. */
  sizeBytes: number;
  videoBase64: string;
  focus: string[];
}

export type VideoRequestValidation =
  | { ok: true; values: VideoRequestValues }
  | { ok: false; error: string };

/**
 * Validates one request body for POST /api/video-analyze.
 *
 * Nothing from the browser is trusted: the file name is a bare name, the type
 * must be on the allowlist, the payload must be real base64 under the size
 * cap (measured from the payload itself), and the focus list must be ids we
 * offer - unknown values are rejected, never silently swapped.
 */
export function validateVideoRequest(body: unknown): VideoRequestValidation {
  if (typeof body !== "object" || body === null) {
    return { ok: false, error: "Expected a JSON body with a 'video' string." };
  }

  const { fileName, mimeType, video, focus } = body as {
    fileName?: unknown;
    mimeType?: unknown;
    video?: unknown;
    focus?: unknown;
  };

  if (
    typeof fileName !== "string" ||
    fileName.trim().length === 0 ||
    fileName.length > 255 ||
    /[/\\]/.test(fileName)
  ) {
    return { ok: false, error: "Expected a plain file name for the video." };
  }

  if (typeof mimeType !== "string" || !isSupportedVideoMime(mimeType)) {
    return { ok: false, error: "Unsupported video type. Upload an MP4 or WebM video." };
  }

  if (typeof video !== "string" || !isBase64Payload(video)) {
    return { ok: false, error: "The video data is missing or not valid base64." };
  }

  const sizeBytes = approximateBytesFromBase64(video);

  if (sizeBytes <= 0) {
    return { ok: false, error: "That video file is empty." };
  }

  if (sizeBytes > MAX_VIDEO_BYTES) {
    return { ok: false, error: sizeLimitMessage() };
  }

  let focusIds: string[];

  if (focus === undefined || focus === null) {
    focusIds = [...DEFAULT_FOCUS_IDS];
  } else if (Array.isArray(focus) && focus.every((id) => typeof id === "string")) {
    // Unknown ids are REJECTED, never silently dropped - the same contract
    // the chat model and thumbnail style allowlists use.
    if (focus.length === 0 || !focus.every(isKnownFocus)) {
      return { ok: false, error: "Unknown analysis option." };
    }
    focusIds = [...new Set(focus)];
  } else {
    return { ok: false, error: "Unknown analysis option." };
  }

  return { ok: true, values: { fileName: fileName.trim(), mimeType, sizeBytes, videoBase64: video, focus: focusIds } };
}

/**
 * Shown when the service rate-limits or exhausts the account's request
 * quota. Video analysis was verified to work on this account, so this is a
 * usage limit rather than a missing feature - and no partial result is ever
 * shown as if it were the answer.
 */
export const VIDEO_QUOTA_MESSAGE =
  "Video analysis is temporarily unavailable: the analysis service is rate-limiting this account's requests or the request quota has been exhausted. Wait a while and try again - no analysis is shown because none was produced.";

/**
 * Shown when the service cannot process a specific file. Some screen
 * recordings and app exports use encodings the service rejects (seen during
 * verification: "The file failed to be processed."), which is a property of
 * the file, not of the account.
 */
export const VIDEO_UNSUPPORTED_MESSAGE =
  "The analysis service could not process this video file. Some recordings and exports use encodings it cannot read. Try re-exporting the clip as a standard MP4 (H.264) or WebM and analyse it again.";

/** True when an upstream error detail is a quota or rate-limit rejection. */
export function isVideoQuotaDetail(detail: string): boolean {
  return isQuotaDetail(detail);
}

/** True when an upstream error detail means this particular file was rejected. */
export function isUnsupportedDetail(detail: string): boolean {
  return /failed to (?:be )?process(?:ed)?|no compatible|corrupt|invalid video|could not (?:be )?parse|decode|unsupported (?:video|media|format)/i.test(
    detail,
  );
}
