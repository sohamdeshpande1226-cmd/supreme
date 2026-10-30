/**
 * Pure logic for the AI Thumbnail Maker.
 *
 * No React, no DOM, no network, no secrets - this module is imported by the
 * client component, by POST /api/thumbnail and by the unit tests, so every
 * decision it makes is shared by all three and can be pinned in tests.
 *
 * Everything here is provider-neutral: no service is named, because this file
 * lives under src/components (which the provider-name leak test scans) and
 * because strings from it can reach the browser.
 */

/** One visual direction offered in the style picker. */
export interface ThumbnailStyle {
  /** Stable id, sent to the server and re-checked there. */
  id: string;
  /** UI label. Neutral wording only. */
  label: string;
  /** How the look is described to the image service in the prompt. */
  promptHint: string;
}

export const THUMBNAIL_STYLES: readonly ThumbnailStyle[] = [
  {
    id: "cinematic",
    label: "Cinematic",
    promptHint:
      "cinematic movie-poster look, dramatic key lighting, deep contrast, subtle film grain, epic mood",
  },
  {
    id: "bold",
    label: "Bold & Bright",
    promptHint:
      "vivid saturated colors, punchy high-contrast shapes, energetic commercial style, strong focal subject",
  },
  {
    id: "neon",
    label: "Neon Gaming",
    promptHint:
      "glowing neon accents, dark moody background, futuristic gaming aesthetic, electric rim light",
  },
  {
    id: "minimal",
    label: "Minimal Clean",
    promptHint:
      "clean minimal composition, soft gradient background, generous negative space, modern flat design",
  },
  {
    id: "educational",
    label: "Educational",
    promptHint:
      "friendly educational style, bright readable shapes, approachable classroom-illustration feel, clear subject",
  },
];

export const DEFAULT_STYLE_ID = "cinematic";

/** Cap on the subject, enforced client-side (counter) and server-side (route). */
export const MAX_SUBJECT_LENGTH = 1_200;

/** Cap on the optional title drawn over the image before download. */
export const MAX_OVERLAY_LENGTH = 40;

/**
 * What the service is asked to compose.
 *
 * The model picks its own pixel dimensions, so the aspect is steered through
 * the prompt rather than promised as an exact size - the UI never claims a
 * resolution the service did not return.
 */
const ASPECT_HINT =
  "widescreen 16:9 YouTube video thumbnail composition, bold readable shapes at a glance";

/** True only for a style id the picker offers. */
export function isKnownStyle(id: string): boolean {
  return THUMBNAIL_STYLES.some((style) => style.id === id);
}

/** Resolves a style id, falling back to the default instead of throwing. */
export function getStyle(id: string): ThumbnailStyle {
  return THUMBNAIL_STYLES.find((style) => style.id === id) ?? THUMBNAIL_STYLES[0]!;
}

/**
 * Builds the full prompt sent to the image service.
 *
 * The image is deliberately asked for WITHOUT any lettering: rendered text
 * comes out unreliable in generated images, so titles are drawn locally on
 * the canvas instead (see the overlay text field in the tool).
 */
export function buildThumbnailPrompt(subject: string, styleId: string): string {
  const style = getStyle(styleId);
  const trimmed = subject.trim().slice(0, MAX_SUBJECT_LENGTH);

  return [
    `Create a ${ASPECT_HINT} about: ${trimmed}.`,
    `Visual style: ${style.promptHint}.`,
    "Leave clear space where a short title can be overlaid later.",
    "Do not draw any text, letters, numbers, logos, captions or watermarks in the image.",
  ].join(" ");
}

export type ThumbnailValidation =
  | { ok: true; subject: string; styleId: string }
  | { ok: false; error: string };

/**
 * Validates one request body, mirroring how the chat route treats input:
 * nothing is trusted, unknown values are rejected (never silently swapped),
 * and long values are capped before they can reach the image service.
 */
export function validateThumbnailRequest(body: unknown): ThumbnailValidation {
  if (typeof body !== "object" || body === null) {
    return { ok: false, error: "Expected a JSON body with a 'prompt' string." };
  }

  const { prompt, style } = body as { prompt?: unknown; style?: unknown };

  if (typeof prompt !== "string" || prompt.trim().length === 0) {
    return { ok: false, error: "Describe the video you want a thumbnail for." };
  }

  const subject = prompt.trim().slice(0, MAX_SUBJECT_LENGTH);

  if (style === null || style === undefined) {
    return { ok: true, subject, styleId: DEFAULT_STYLE_ID };
  }

  if (typeof style !== "string" || !isKnownStyle(style)) {
    return { ok: false, error: "Unknown style." };
  }

  return { ok: true, subject, styleId: style };
}

/** Dated export name, matching the Content Writer's naming scheme. */
export function thumbnailFileName(date: Date = new Date()): string {
  return `supreme-ai-thumbnail-${date.toISOString().slice(0, 10)}.png`;
}

/**
 * Font size (px) for the overlay title at a given image width.
 *
 * Scales with the image so the title keeps the same visual weight on any
 * size the service returns, clamped so it never becomes unreadable tiny or
 * comically large.
 */
export function overlayFontSize(imageWidth: number): number {
  const scaled = Math.round(imageWidth * 0.075);
  return Math.min(96, Math.max(24, scaled));
}

/**
 * The single message shown when the account behind the server has image
 * generation switched off (free tier / no billing).
 *
 * Provider-neutral, actionable, and never pretends a placeholder was an
 * image. Kept here so the server error and the tests share one wording.
 */
export const IMAGE_QUOTA_MESSAGE =
  "Image generation is not enabled on this account yet. The service is rejecting image requests because billing has not been turned on for the project behind this app - enable billing (or a plan that includes image generation) and Generate will return a real thumbnail. Nothing is faked in the meantime.";

/**
 * True when an upstream error detail is a quota/billing rejection.
 *
 * The quota payload arrives as a JSON error string, so this checks the two
 * markers actually seen in it: a RESOURCE_EXHAUSTED status and the service's
 * own quota wording ("Quota exceeded for metric..." / "exceeded your current
 * quota").
 */
export function isQuotaDetail(detail: string): boolean {
  return /RESOURCE_EXHAUSTED/i.test(detail) || /\bquota\b/i.test(detail);
}
