/**
 * Pure logic for the Photo Studio editor (Phase 1).
 *
 * No React, no DOM, no network, no secrets - imported by the future editor
 * component, by any server route that validates editor payloads, and by the
 * unit tests, so every decision it makes is shared by all three and pinned
 * in tests.
 *
 * Everything here is real behaviour, not stubs: crop rectangles are clamped
 * to whole pixels inside the image, transforms produce honest sizes, filter
 * strings are exactly what the canvas `filter` property accepts, layer
 * operations return the SAME array reference when nothing changed (so the
 * editor can skip pointless history commits), and history is a bounded
 * snapshot stack with slider-friendly coalescing.
 *
 * Provider-neutral by design: no service is named anywhere in this module.
 */

/* -------------------------------------------------------------------------- */
/* Image dimensions                                                            */
/* -------------------------------------------------------------------------- */

/**
 * The hard per-side ceiling. Browsers refuse to allocate canvases beyond
 * ~16384 px on a side, so a larger image can never be edited or exported
 * here and is rejected with an explanation instead of crashing the tab.
 */
export const MAX_CANVAS_SIZE = 16384;

/**
 * Total-pixel budget (64 megapixels). A canvas within the per-side limit can
 * still be far too large to allocate (e.g. 16384 x 16384 is 268 MP), so the
 * editor refuses pathological sizes honestly rather than freezing the tab.
 */
export const MAX_TOTAL_PIXELS = 64_000_000;

export interface PixelSize {
  width: number;
  height: number;
}

export type SizeValidation = { ok: true } | { ok: false; error: string };

/** Decodes to megapixels, e.g. 4000 x 3000 -> 12. */
export function megapixelsOf(size: PixelSize): number {
  return (size.width * size.height) / 1_000_000;
}

/** Human-readable megapixels for messages, e.g. "12.0 megapixels". */
export function formatMegapixels(size: PixelSize): string {
  return `${megapixelsOf(size).toFixed(1)} megapixels`;
}

/**
 * Validates one image's pixel dimensions before it is accepted.
 *
 * Non-integers, zero/negative sizes, anything past the per-side ceiling and
 * anything past the total-pixel budget are each refused with a sentence that
 * says exactly what is wrong and what the limits are.
 */
export function validateImageDimensions(size: PixelSize): SizeValidation {
  const { width, height } = size;

  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height)
  ) {
    return { ok: false, error: "Image dimensions must be whole numbers of pixels." };
  }

  if (width < 1 || height < 1) {
    return { ok: false, error: "Images must be at least 1 pixel wide and tall." };
  }

  if (width > MAX_CANVAS_SIZE || height > MAX_CANVAS_SIZE) {
    return {
      ok: false,
      error: `Image is ${width}x${height} pixels; the maximum supported size is ${MAX_CANVAS_SIZE} pixels per side.`,
    };
  }

  if (width * height > MAX_TOTAL_PIXELS) {
    return {
      ok: false,
      error:
        `Image is ${width}x${height} pixels (${formatMegapixels(size)}); ` +
        `that is above the ${MAX_TOTAL_PIXELS / 1_000_000}-megapixel canvas budget this editor supports.`,
    };
  }

  return { ok: true };
}

/**
 * Scales a size down to fit both limits, preserving the aspect ratio.
 * Sizes that already fit are returned unchanged with `scaled: false`.
 */
export function clampDimensionsToMax(size: PixelSize): PixelSize & { scaled: boolean } {
  const width = Math.max(1, size.width);
  const height = Math.max(1, size.height);

  const sideFactor = Math.min(MAX_CANVAS_SIZE / width, MAX_CANVAS_SIZE / height, 1);
  const pixelFactor = Math.sqrt(MAX_TOTAL_PIXELS / (width * height));
  const factor = Math.min(sideFactor, pixelFactor, 1);

  if (factor >= 1) return { width, height, scaled: false };

  return {
    width: Math.max(1, Math.floor(width * factor)),
    height: Math.max(1, Math.floor(height * factor)),
    scaled: true,
  };
}

/* -------------------------------------------------------------------------- */
/* Crop                                                                        */
/* -------------------------------------------------------------------------- */

/** A crop rectangle in whole source pixels. */
export interface CropRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** An aspect-ratio choice. `ratio: null` means free-form. */
export interface AspectPreset {
  id: string;
  label: string;
  /** width / height, or null for free. */
  ratio: number | null;
}

/** The aspect ratios offered by the crop tool. */
export const ASPECT_PRESETS: readonly AspectPreset[] = [
  { id: "free", label: "Free", ratio: null },
  { id: "1:1", label: "Square", ratio: 1 },
  { id: "4:5", label: "Portrait", ratio: 4 / 5 },
  { id: "16:9", label: "Landscape", ratio: 16 / 9 },
  { id: "9:16", label: "Story", ratio: 9 / 16 },
  { id: "3:2", label: "Classic", ratio: 3 / 2 },
  { id: "2:3", label: "Classic portrait", ratio: 2 / 3 },
];

/** Smallest crop the editor will produce, in pixels. */
export const MIN_CROP_SIZE = 1;

/** True for a preset id the crop tool offers. */
export function isKnownAspect(id: string): boolean {
  return ASPECT_PRESETS.some((preset) => preset.id === id);
}

/** Resolves a preset; falls back to free-form instead of throwing. */
export function getAspectPreset(id: string): AspectPreset {
  return ASPECT_PRESETS.find((preset) => preset.id === id) ?? ASPECT_PRESETS[0]!;
}

/** The starting crop for a fresh image: everything. */
export function defaultCrop(size: PixelSize): CropRect {
  return { x: 0, y: 0, width: Math.round(size.width), height: Math.round(size.height) };
}

/**
 * Clamps a crop rectangle to whole pixels entirely inside the image, never
 * smaller than MIN_CROP_SIZE. Non-finite fields fall back to safe values so
 * a broken input cannot poison the canvas maths.
 */
export function clampCrop(crop: CropRect, size: PixelSize): CropRect {
  const imageWidth = Math.max(MIN_CROP_SIZE, Math.round(size.width));
  const imageHeight = Math.max(MIN_CROP_SIZE, Math.round(size.height));

  const rawWidth = Number.isFinite(crop.width) ? Math.round(crop.width) : imageWidth;
  const rawHeight = Number.isFinite(crop.height) ? Math.round(crop.height) : imageHeight;

  const width = Math.min(Math.max(MIN_CROP_SIZE, rawWidth), imageWidth);
  const height = Math.min(Math.max(MIN_CROP_SIZE, rawHeight), imageHeight);

  const rawX = Number.isFinite(crop.x) ? Math.round(crop.x) : 0;
  const rawY = Number.isFinite(crop.y) ? Math.round(crop.y) : 0;

  const x = Math.min(Math.max(0, rawX), Math.max(0, imageWidth - width));
  const y = Math.min(Math.max(0, rawY), Math.max(0, imageHeight - height));

  return { x, y, width, height };
}

/** Centre point of a crop rectangle. */
export function cropCenter(crop: CropRect): { x: number; y: number } {
  return { x: crop.x + crop.width / 2, y: crop.y + crop.height / 2 };
}

/** Area of a crop in square pixels (for "covers X%" style readouts). */
export function cropArea(crop: CropRect): number {
  return crop.width * crop.height;
}

/**
 * Adjusts a crop to match an aspect ratio with the smallest possible change:
 * the current width is kept and the height derived from it, the derived
 * height only falls back to the image height (scaling the width with it) when
 * it would not fit, and the centre is preserved, shifted just enough to stay
 * inside the image. A null or invalid ratio means "clamp only".
 */
export function constrainCropToAspect(
  crop: CropRect,
  ratio: number | null,
  size: PixelSize,
): CropRect {
  const base = clampCrop(crop, size);

  if (ratio === null || !Number.isFinite(ratio) || ratio <= 0) return base;

  let width = base.width;
  let height = Math.round(width / ratio);

  if (height > Math.round(size.height)) {
    height = Math.max(MIN_CROP_SIZE, Math.round(size.height));
    width = Math.max(MIN_CROP_SIZE, Math.round(height * ratio));
  }

  const centre = cropCenter(base);
  const x = Math.min(
    Math.max(0, Math.round(centre.x - width / 2)),
    Math.max(0, Math.round(size.width) - width),
  );
  const y = Math.min(
    Math.max(0, Math.round(centre.y - height / 2)),
    Math.max(0, Math.round(size.height) - height),
  );

  return { x, y, width, height };
}

/* -------------------------------------------------------------------------- */
/* Rotation and flip                                                           */
/* -------------------------------------------------------------------------- */

/** Clockwise quarter turns. */
export type RotationDegrees = 0 | 90 | 180 | 270;

export interface TransformState {
  rotation: RotationDegrees;
  flipH: boolean;
  flipV: boolean;
}

export type TransformAction = "rotate-cw" | "rotate-ccw" | "flip-horizontal" | "flip-vertical" | "reset";

export const IDENTITY_TRANSFORM: TransformState = {
  rotation: 0,
  flipH: false,
  flipV: false,
};

/** Snaps any angle to the nearest quarter turn; invalid input becomes 0. */
export function normalizeRotation(degrees: number): RotationDegrees {
  if (!Number.isFinite(degrees)) return 0;
  const quarter = ((Math.round(degrees / 90) * 90) % 360 + 360) % 360;
  return quarter as RotationDegrees;
}

/** Displayed size after rotation (quarter turns 90/270 swap the sides). */
export function transformedSize(size: PixelSize, rotation: RotationDegrees): PixelSize {
  return rotation === 90 || rotation === 270
    ? { width: size.height, height: size.width }
    : { width: size.width, height: size.height };
}

/** True when the transform changes nothing. */
export function isIdentityTransform(transform: TransformState): boolean {
  return (
    transform.rotation === 0 && transform.flipH === false && transform.flipV === false
  );
}

/**
 * The transform reducer. Rotation accumulates in quarter turns; each flip
 * action TOGGLES its axis (a second click mirrors back, as editors do).
 */
export function nextTransform(
  state: TransformState,
  action: TransformAction,
): TransformState {
  switch (action) {
    case "rotate-cw":
      return { ...state, rotation: normalizeRotation(state.rotation + 90) };
    case "rotate-ccw":
      return { ...state, rotation: normalizeRotation(state.rotation - 90) };
    case "flip-horizontal":
      return { ...state, flipH: !state.flipH };
    case "flip-vertical":
      return { ...state, flipV: !state.flipV };
    case "reset":
      return { ...IDENTITY_TRANSFORM };
  }
}

/* -------------------------------------------------------------------------- */
/* Adjustments and filter presets                                              */
/* -------------------------------------------------------------------------- */

/** Pixel-adjustment values, in the units the CSS/canvas `filter` accepts. */
export interface Adjustments {
  brightness: number;
  contrast: number;
  saturate: number;
  grayscale: number;
  sepia: number;
  hueRotate: number;
  blur: number;
}

/** One slider's contract: bounds, step precision and the CSS filter name. */
export interface AdjustmentMeta {
  id: keyof Adjustments;
  /** CSS filter function name, e.g. hue-rotate. */
  cssName: string;
  label: string;
  min: number;
  max: number;
  /** Decimal places kept for this adjustment. */
  decimals: number;
  unit: "%" | "px" | "deg";
}

/** Slider metadata - the single source of truth for clamping and formatting. */
export const ADJUSTMENT_META: readonly AdjustmentMeta[] = [
  { id: "brightness", cssName: "brightness", label: "Brightness", min: 0, max: 200, decimals: 0, unit: "%" },
  { id: "contrast", cssName: "contrast", label: "Contrast", min: 0, max: 200, decimals: 0, unit: "%" },
  { id: "saturate", cssName: "saturate", label: "Saturation", min: 0, max: 200, decimals: 0, unit: "%" },
  { id: "grayscale", cssName: "grayscale", label: "Greyscale", min: 0, max: 100, decimals: 0, unit: "%" },
  { id: "sepia", cssName: "sepia", label: "Sepia", min: 0, max: 100, decimals: 0, unit: "%" },
  { id: "hueRotate", cssName: "hue-rotate", label: "Hue", min: 0, max: 360, decimals: 0, unit: "deg" },
  { id: "blur", cssName: "blur", label: "Blur", min: 0, max: 20, decimals: 1, unit: "px" },
];

export const DEFAULT_ADJUSTMENTS: Adjustments = {
  brightness: 100,
  contrast: 100,
  saturate: 100,
  grayscale: 0,
  sepia: 0,
  hueRotate: 0,
  blur: 0,
};

/**
 * Coerces and clamps a loose record of adjustment values into a complete,
 * in-range Adjustments. Missing, non-numeric or non-finite entries fall back
 * to the default, so slider state from any source becomes safe here.
 */
export function clampAdjustments(
  input: Partial<Record<keyof Adjustments, unknown>>,
): Adjustments {
  const result = { ...DEFAULT_ADJUSTMENTS };

  for (const meta of ADJUSTMENT_META) {
    const raw = input[meta.id];
    const numeric = typeof raw === "number" ? raw : Number(raw);

    if (raw === undefined || raw === null || !Number.isFinite(numeric)) continue;

    const clamped = Math.min(Math.max(meta.min, numeric), meta.max);
    const factor = 10 ** meta.decimals;
    result[meta.id] = Math.round(clamped * factor) / factor;
  }

  return result;
}

/** True when every adjustment is at its neutral default. */
export function isDefaultAdjustments(adjustments: Adjustments): boolean {
  return ADJUSTMENT_META.every(
    (meta) => adjustments[meta.id] === DEFAULT_ADJUSTMENTS[meta.id],
  );
}

/**
 * Builds the exact `filter` string for the canvas context: only non-default
 * entries appear, in a fixed order, and an all-default set becomes "none".
 */
export function buildFilterString(adjustments: Adjustments): string {
  const clauses: string[] = [];

  for (const meta of ADJUSTMENT_META) {
    const value = adjustments[meta.id];
    if (value === DEFAULT_ADJUSTMENTS[meta.id]) continue;
    clauses.push(`${meta.cssName}(${value}${meta.unit})`);
  }

  return clauses.length > 0 ? clauses.join(" ") : "none";
}

/** A curated look: only the fields it defines are overridden. */
export interface FilterPreset {
  id: string;
  label: string;
  adjustments: Partial<Adjustments>;
}

/** The filter looks offered by the editor. */
export const FILTER_PRESETS: readonly FilterPreset[] = [
  { id: "original", label: "Original", adjustments: {} },
  { id: "mono", label: "Mono", adjustments: { grayscale: 100 } },
  { id: "sepia-tone", label: "Sepia tone", adjustments: { sepia: 100 } },
  { id: "vivid", label: "Vivid", adjustments: { saturate: 140, contrast: 110 } },
  {
    id: "soft-focus",
    label: "Soft focus",
    adjustments: { blur: 1.5, brightness: 105 },
  },
  {
    id: "dramatic",
    label: "Dramatic",
    adjustments: { contrast: 130, saturate: 80, brightness: 95 },
  },
];

/**
 * Applies a preset's fields over a base set (defaults when omitted), clamped.
 * An unknown preset id leaves the base untouched.
 */
export function applyPreset(
  presetId: string,
  base: Adjustments = DEFAULT_ADJUSTMENTS,
): Adjustments {
  const preset = FILTER_PRESETS.find((entry) => entry.id === presetId);
  if (!preset) return clampAdjustments({ ...base });
  return clampAdjustments({ ...base, ...preset.adjustments });
}

/**
 * The preset a set of adjustments exactly equals, or "custom". Lets the UI
 * show the active look as a selected chip without guessing.
 */
export function matchPreset(adjustments: Adjustments): string {
  const current = clampAdjustments({ ...adjustments });

  for (const preset of FILTER_PRESETS) {
    const candidate = applyPreset(preset.id);
    if (ADJUSTMENT_META.every((meta) => candidate[meta.id] === current[meta.id])) {
      return preset.id;
    }
  }

  return "custom";
}

/* -------------------------------------------------------------------------- */
/* Layers                                                                      */
/* -------------------------------------------------------------------------- */

export type LayerKind = "image" | "text" | "shape";

export const LAYER_KINDS: readonly LayerKind[] = ["image", "text", "shape"];

/**
 * One stackable item. The containing ARRAY order is the stacking order:
 * index 0 renders first (bottom), the last entry renders on top.
 */
export interface Layer {
  id: string;
  kind: LayerKind;
  name: string;
  visible: boolean;
  locked: boolean;
  /** 0 (invisible) to 1 (opaque). */
  opacity: number;
}

/** First free "layer-N" id, so creations are deterministic in tests. */
export function makeLayerId(takenIds: readonly string[]): string {
  const taken = new Set(takenIds);
  let index = 1;

  while (taken.has(`layer-${index}`)) index += 1;

  return `layer-${index}`;
}

/** Builds a new layer with honest defaults (visible, unlocked, opaque). */
export function makeLayer(
  kind: LayerKind,
  name: string,
  takenIds: readonly string[],
): Layer {
  const trimmed = name.trim();
  return {
    id: makeLayerId(takenIds),
    kind,
    name: trimmed.length > 0 ? trimmed : `${kind} layer`,
    visible: true,
    locked: false,
    opacity: 1,
  };
}

/** Looks up one layer by id. */
export function getLayer(layers: readonly Layer[], id: string): Layer | undefined {
  return layers.find((layer) => layer.id === id);
}

/**
 * The topmost VISIBLE layer - the one a click on the canvas should hit first.
 */
export function topVisibleLayer(layers: readonly Layer[]): Layer | undefined {
  for (let index = layers.length - 1; index >= 0; index -= 1) {
    const layer = layers[index]!;
    if (layer.visible) return layer;
  }
  return undefined;
}

/** A locked layer cannot be edited - only shown/hidden. */
export function isLayerEditable(layer: Layer): boolean {
  return !layer.locked;
}

/**
 * Moves a layer to a stacking index (clamped). Returns the SAME array when
 * the id is unknown, the layer is locked, or it is already there.
 */
export function moveLayer(
  layers: readonly Layer[],
  id: string,
  toIndex: number,
): readonly Layer[] {
  const from = layers.findIndex((layer) => layer.id === id);
  if (from === -1) return layers;
  if (layers[from]!.locked) return layers;

  const target = Math.min(Math.max(0, Math.floor(toIndex)), layers.length - 1);
  if (target === from) return layers;

  const copy = [...layers];
  const [moved] = copy.splice(from, 1);
  copy.splice(target, 0, moved!);
  return copy;
}

/** Moves a layer one step up or down the stack. */
export function reorderLayer(
  layers: readonly Layer[],
  id: string,
  direction: "up" | "down",
): readonly Layer[] {
  const from = layers.findIndex((layer) => layer.id === id);
  if (from === -1) return layers;
  return moveLayer(layers, id, direction === "up" ? from + 1 : from - 1);
}

/** Removes a layer. Same array when the id is unknown. */
export function removeLayer(layers: readonly Layer[], id: string): readonly Layer[] {
  const index = layers.findIndex((layer) => layer.id === id);
  if (index === -1) return layers;
  return layers.filter((layer) => layer.id !== id);
}

/** Shows or hides a layer. Same array when it already has that state. */
export function setLayerVisible(
  layers: readonly Layer[],
  id: string,
  visible: boolean,
): readonly Layer[] {
  const index = layers.findIndex((layer) => layer.id === id);
  if (index === -1) return layers;
  if (layers[index]!.visible === visible) return layers;
  return layers.map((layer) => (layer.id === id ? { ...layer, visible } : layer));
}

/** Locks or unlocks a layer. Same array when it already has that state. */
export function setLayerLocked(
  layers: readonly Layer[],
  id: string,
  locked: boolean,
): readonly Layer[] {
  const index = layers.findIndex((layer) => layer.id === id);
  if (index === -1) return layers;
  if (layers[index]!.locked === locked) return layers;
  return layers.map((layer) => (layer.id === id ? { ...layer, locked } : layer));
}

/**
 * Sets opacity, clamped to 0..1 and rounded to two decimals. Locked layers
 * and non-finite values are refused (same array returned).
 */
export function setLayerOpacity(
  layers: readonly Layer[],
  id: string,
  opacity: number,
): readonly Layer[] {
  const index = layers.findIndex((layer) => layer.id === id);
  if (index === -1) return layers;
  if (layers[index]!.locked) return layers;
  if (!Number.isFinite(opacity)) return layers;

  const clamped = Math.round(Math.min(Math.max(0, opacity), 1) * 100) / 100;
  if (layers[index]!.opacity === clamped) return layers;

  return layers.map((layer) => (layer.id === id ? { ...layer, opacity: clamped } : layer));
}

/* -------------------------------------------------------------------------- */
/* Undo / redo history                                                         */
/* -------------------------------------------------------------------------- */

/** Default number of undo steps kept. */
export const DEFAULT_HISTORY_LIMIT = 50;

/**
 * A bounded snapshot history: everything before `present` is undoable,
 * everything after it is redoable. `lastCommitKey` powers coalescing so a
 * dragged slider becomes ONE undo step, not one per pointer event.
 */
export interface History<T> {
  past: readonly T[];
  present: T;
  future: readonly T[];
  limit: number;
  lastCommitKey: string | null;
}

/** Starts a history at one snapshot. */
export function createHistory<T>(
  present: T,
  limit: number = DEFAULT_HISTORY_LIMIT,
): History<T> {
  const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.floor(limit)) : DEFAULT_HISTORY_LIMIT;
  return { past: [], present, future: [], limit: safeLimit, lastCommitKey: null };
}

/** True when there is a step to undo. */
export function canUndo<T>(history: History<T>): boolean {
  return history.past.length > 0;
}

/** True when there is a step to redo. */
export function canRedo<T>(history: History<T>): boolean {
  return history.future.length > 0;
}

/**
 * Records a new state as an undo step.
 *
 * - Committing the identical snapshot (Object.is) is a no-op.
 * - Passing the same coalesceKey as the previous commit REPLACES the present
 *   instead of pushing, so a slider drag collapses into one undo entry.
 * - Redo is cleared by any new commit (the future forks away).
 * - Past is trimmed to the limit, dropping the OLDEST step.
 */
export function commitHistory<T>(
  history: History<T>,
  next: T,
  coalesceKey?: string,
): History<T> {
  if (Object.is(history.present, next)) return history;

  if (coalesceKey !== undefined && coalesceKey === history.lastCommitKey) {
    return { ...history, present: next };
  }

  const past = [...history.past, history.present];

  return {
    ...history,
    past: past.length > history.limit ? past.slice(past.length - history.limit) : past,
    present: next,
    future: [],
    lastCommitKey: coalesceKey ?? null,
  };
}

/**
 * Replaces the present WITHOUT creating an undo step - for in-progress
 * edits (a slider mid-drag) whose first commit already went in.
 */
export function replacePresent<T>(history: History<T>, next: T): History<T> {
  if (Object.is(history.present, next)) return history;
  return { ...history, present: next };
}

/** One step back. Returns the SAME history when nothing is undoable. */
export function undoHistory<T>(history: History<T>): History<T> {
  const { past, present, future } = history;
  if (past.length === 0) return history;

  return {
    ...history,
    past: past.slice(0, -1),
    present: past[past.length - 1]!,
    future: [present, ...future],
    // A commit after an undo must push, never coalesce into the pre-undo step.
    lastCommitKey: null,
  };
}

/** One step forward. Returns the SAME history when nothing is redoable. */
export function redoHistory<T>(history: History<T>): History<T> {
  const { past, present, future } = history;
  if (future.length === 0) return history;

  return {
    ...history,
    past: [...past, present],
    present: future[0]!,
    future: future.slice(1),
    lastCommitKey: null,
  };
}

/* -------------------------------------------------------------------------- */
/* Export                                                                      */
/* -------------------------------------------------------------------------- */

export type ExportFormat = "png" | "jpeg" | "webp";

export interface ExportFormatMeta {
  id: ExportFormat;
  label: string;
  /** MIME type for the blob. */
  mimeType: string;
  /** File extension including the dot. */
  extension: string;
  supportsTransparency: boolean;
  /** Whether the quality slider affects this format. */
  usesQuality: boolean;
}

/** The formats the export step can produce. */
export const EXPORT_FORMATS: readonly ExportFormatMeta[] = [
  {
    id: "png",
    label: "PNG",
    mimeType: "image/png",
    extension: ".png",
    supportsTransparency: true,
    usesQuality: false,
  },
  {
    id: "jpeg",
    label: "JPEG",
    mimeType: "image/jpeg",
    extension: ".jpg",
    supportsTransparency: false,
    usesQuality: true,
  },
  {
    id: "webp",
    label: "WebP",
    mimeType: "image/webp",
    extension: ".webp",
    supportsTransparency: true,
    usesQuality: true,
  },
];

export const MIN_QUALITY = 0.1;
export const MAX_QUALITY = 1;
export const DEFAULT_QUALITY = 0.92;

export interface ExportSettings {
  format: ExportFormat;
  /** 0..1, only meaningful for formats with usesQuality. */
  quality: number;
}

export const DEFAULT_EXPORT_SETTINGS: ExportSettings = {
  format: "png",
  quality: DEFAULT_QUALITY,
};

/** Type guard for an export format id. */
export function isExportFormat(value: unknown): value is ExportFormat {
  return EXPORT_FORMATS.some((meta) => meta.id === value);
}

/** Metadata for a format, or null when the id is unknown. */
export function getExportFormat(id: unknown): ExportFormatMeta | null {
  return EXPORT_FORMATS.find((meta) => meta.id === id) ?? null;
}

/** Clamps a loose quality value; anything unusable becomes the default. */
export function clampQuality(quality: unknown): number {
  const numeric = typeof quality === "number" ? quality : Number(quality);
  if (quality === undefined || quality === null || !Number.isFinite(numeric)) {
    return DEFAULT_QUALITY;
  }
  return Math.min(Math.max(MIN_QUALITY, numeric), MAX_QUALITY);
}

export type ExportSettingsValidation =
  | { ok: true; settings: ExportSettings }
  | { ok: false; error: string };

/**
 * Validates one export request. Unknown formats are REJECTED (never silently
 * swapped), quality is clamped into the real range.
 */
export function validateExportSettings(input: unknown): ExportSettingsValidation {
  if (typeof input !== "object" || input === null) {
    return { ok: false, error: "Expected an export settings object." };
  }

  const { format, quality } = input as { format?: unknown; quality?: unknown };

  if (!isExportFormat(format)) {
    return { ok: false, error: "Unknown export format. Choose PNG, JPEG or WebP." };
  }

  if (
    quality !== undefined &&
    quality !== null &&
    (typeof quality !== "number" || !Number.isFinite(quality))
  ) {
    return { ok: false, error: "Export quality must be a number between 0 and 1." };
  }

  return { ok: true, settings: { format, quality: clampQuality(quality) } };
}

/** MIME type for a format; unknown ids fall back to PNG's. */
export function exportMimeFor(format: ExportFormat): string {
  return getExportFormat(format)?.mimeType ?? "image/png";
}

/** File name for an export: the base name's extension is replaced. */
export function exportFileName(baseName: string, format: ExportFormat): string {
  const trimmed = baseName.trim();
  const stem = trimmed.replace(/\.[^.]+$/, "").trim();
  const extension = getExportFormat(format)?.extension ?? ".png";
  return `${stem.length > 0 ? stem : "photo"}${extension}`;
}

/** Context for export warnings. */
export interface ExportContext {
  hasAlpha: boolean;
  sourceWidth: number;
  sourceHeight: number;
  outputWidth: number;
  outputHeight: number;
}

/**
 * Honest pre-flight warnings: a lossy export that would discard transparency,
 * and an upscale that cannot invent detail. Empty array means nothing to say.
 */
export function exportWarnings(
  settings: ExportSettings,
  context: ExportContext,
): string[] {
  const warnings: string[] = [];
  const meta = getExportFormat(settings.format);

  if (meta && !meta.supportsTransparency && context.hasAlpha) {
    warnings.push(
      "JPEG does not support transparency - transparent areas will be filled with white.",
    );
  }

  if (
    context.outputWidth > context.sourceWidth ||
    context.outputHeight > context.sourceHeight
  ) {
    warnings.push(
      "The output is larger than the original image; fine detail may look soft.",
    );
  }

  return warnings;
}
