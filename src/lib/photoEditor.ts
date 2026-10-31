/**
 * The Photo Studio document model - Phase 2's pure editing engine.
 *
 * A PhotoDocument is everything the editor can do to one photo: the crop in
 * SOURCE pixels, the rotation/flip applied after it, the adjustment filter
 * values, the output canvas size after any resize, and the text/shape layers
 * stacked on top. Every operation returns a NEW document, so each one is a
 * single undo entry and every number here is pinned by tests.
 *
 * No React, no DOM, no network, no dependencies beyond photoLogic.ts - the
 * component draws what this module computes and nothing more.
 *
 * Provider-neutral by design: no service is named anywhere in this module.
 */

import {
  type Adjustments,
  type CropRect,
  type Layer,
  type PixelSize,
  type TransformAction,
  type TransformState,
  DEFAULT_ADJUSTMENTS,
  MAX_CANVAS_SIZE,
  clampAdjustments,
  clampCrop,
  applyPreset as applyPresetToAdjustments,
  defaultCrop,
  makeLayer,
  makeLayerId,
  nextTransform,
  transformedSize,
} from "./photoLogic.ts";

/** System font stack used for every text layer (no web-font downloads). */
export const PHOTO_FONT_STACK = 'system-ui, -apple-system, "Segoe UI", sans-serif';

/** Smallest font a text layer may have, in pixels. */
export const MIN_FONT_SIZE = 8;
/** Largest font a text layer may have, in pixels. */
export const MAX_FONT_SIZE = 512;

export type TextAlign = "left" | "center" | "right";

/** Shadow blur and offset bounds, in pixels - sliders live inside these. */
export const MIN_SHADOW_BLUR = 0;
export const MAX_SHADOW_BLUR = 64;
export const MIN_SHADOW_OFFSET = -32;
export const MAX_SHADOW_OFFSET = 32;

/** A drop shadow painted behind a text layer's glyphs. */
export interface TextShadow {
  color: string;
  blur: number;
  x: number;
  y: number;
}

/** What a text layer gets when the user switches a shadow on. */
export const DEFAULT_TEXT_SHADOW: TextShadow = { color: "#000000", blur: 8, x: 0, y: 3 };

export interface TextContent {
  text: string;
  fontSize: number;
  color: string;
  bold: boolean;
  italic: boolean;
  align: TextAlign;
  /** Drop shadow behind the glyphs, or null when the text is flat. */
  shadow: TextShadow | null;
}

/**
 * A sticker: an SVG path drawn on a 24 x 24 grid and scaled into the layer's
 * box. Stickers ride on the shape-layer machinery, so moving, resizing,
 * recolouring, reordering, locking and deleting all come for free.
 */
export interface StickerDef {
  readonly id: string;
  readonly name: string;
  readonly path: string;
}

/**
 * The built-in sticker set. Plain path data on a constant grid - no image
 * downloads, no dependencies, and nothing fetched at runtime.
 */
export const STICKERS = [
  {
    id: "star",
    name: "Star",
    path: "M12 2.6l2.85 5.78 6.38.93-4.62 4.5 1.09 6.36L12 17.18l-5.7 3-1.09-6.36-4.62-4.5 6.38-.93z",
  },
  {
    id: "heart",
    name: "Heart",
    path: "M12 20.7l-1.35-1.24C5.5 14.86 2.7 12.3 2.7 9.15 2.7 6.5 4.78 4.5 7.36 4.5c1.47 0 2.89.69 3.82 1.78l.82.97.82-.97A4.97 4.97 0 0 1 16.64 4.5c2.58 0 4.66 2 4.66 4.65 0 3.15-2.8 5.71-7.95 10.31z",
  },
  {
    id: "sparkle",
    name: "Sparkle",
    path: "M10.5 2.5l1.7 4.3 4.3 1.7-4.3 1.7-1.7 4.3-1.7-4.3-4.3-1.7 4.3-1.7zM18 14.5l.95 2.55 2.55.95-2.55.95L18 21.5l-.95-2.55L14.5 18l2.55-.95z",
  },
  {
    id: "bolt",
    name: "Bolt",
    path: "M13.6 2.5L4.8 13.9h5.9L9.6 21.5l9.1-11.6h-6.2z",
  },
  {
    id: "flame",
    name: "Flame",
    path: "M12.3 2.4c.6 2.9 4.9 4.9 4.9 9.3 0 3.3-2.2 6.2-5.2 6.2s-5.2-2.9-5.2-6.2c0-2 .9-3.7 2-5.1.2 1.7.9 2.9 1.9 3.5-.6-3 .4-5.5 1.6-7.7z",
  },
  {
    id: "crown",
    name: "Crown",
    path: "M3 8.2l4.1 3.6L12 4.8l4.9 7 4.1-3.6-1.7 10.6H4.7z",
  },
  {
    id: "play",
    name: "Play",
    path: "M8.6 4.9l10.8 6.5a.7.7 0 0 1 0 1.2L8.6 19.1a.7.7 0 0 1-1-.6V5.5a.7.7 0 0 1 1-.6z",
  },
  {
    id: "check",
    name: "Check",
    path: "M9.7 18.7L3.4 12.4l2.1-2.1 4.2 4.2 9.1-9.1 2.1 2.1z",
  },
] as const;

export type StickerId = (typeof STICKERS)[number]["id"];

export type ShapeKind = "rectangle" | "ellipse" | "triangle" | StickerId;

/** The sticker with this id, or null when the kind is a classic shape. */
export function getSticker(id: string): StickerDef | null {
  return (STICKERS as readonly StickerDef[]).find((sticker) => sticker.id === id) ?? null;
}

/** True when this shape kind is really a sticker from the built-in set. */
export function isStickerId(kind: ShapeKind): boolean {
  return getSticker(kind) !== null;
}

export interface ShapeContent {
  shape: ShapeKind;
  fill: string;
  /** Empty string means no outline. */
  stroke: string;
  strokeWidth: number;
}

interface EditorLayerBase extends Layer {
  /** Position and size in OUTPUT canvas pixels. */
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface TextLayer extends EditorLayerBase {
  kind: "text";
  text: TextContent;
}

export interface ShapeLayer extends EditorLayerBase {
  kind: "shape";
  shape: ShapeContent;
}

/** A stackable item. Array order is stacking order: last entry is on top. */
export type EditorLayer = TextLayer | ShapeLayer;

export interface PhotoDocument {
  /** The uploaded image, in its (possibly scaled-down) pixels. */
  sourceWidth: number;
  sourceHeight: number;
  /** Crop rectangle in SOURCE pixels - always clamped inside the image. */
  crop: CropRect;
  /** Rotation and flips applied to the cropped photo. */
  transform: TransformState;
  /** Pixel adjustments, applied to the photo only - never to layers. */
  adjustments: Adjustments;
  /** Output canvas size: rotated crop, after any explicit resize. */
  outputWidth: number;
  outputHeight: number;
  /** Text and shape layers, bottom-first. */
  layers: EditorLayer[];
}

/** Actions this editor exposes. `reset` is deliberately left to undo/redo. */
export type EditTransformAction = Exclude<TransformAction, "reset">;

/* -------------------------------------------------------------------------- */
/* Document creation                                                          */
/* -------------------------------------------------------------------------- */

/** A fresh document for an image: whole photo, no rotation, no layers. */
export function createDocument(sourceWidth: number, sourceHeight: number): PhotoDocument {
  const size = {
    width: Math.max(1, Math.round(sourceWidth)),
    height: Math.max(1, Math.round(sourceHeight)),
  };

  return {
    sourceWidth: size.width,
    sourceHeight: size.height,
    crop: defaultCrop(size),
    transform: { rotation: 0, flipH: false, flipV: false },
    adjustments: { ...DEFAULT_ADJUSTMENTS },
    outputWidth: size.width,
    outputHeight: size.height,
    layers: [],
  };
}

/** The crop's size in source pixels. */
export function cropSize(doc: PhotoDocument): PixelSize {
  return { width: doc.crop.width, height: doc.crop.height };
}

/** The crop's size after rotation - the output size before any resize. */
export function rotatedCropSize(doc: PhotoDocument): PixelSize {
  return transformedSize(cropSize(doc), doc.transform.rotation);
}

/** The id the next added layer will receive (deterministic, collision-free). */
export function newLayerId(doc: PhotoDocument): string {
  return makeLayerId(doc.layers.map((layer) => layer.id));
}

/* -------------------------------------------------------------------------- */
/* Layer geometry helpers                                                     */
/* -------------------------------------------------------------------------- */

function round(value: number): number {
  return Math.round(value);
}

/**
 * Rescales layer geometry from one canvas size to another, preserving the
 * layout's proportions. Text sizes scale by the geometric mean of the two
 * axes, so a proportional scale keeps type looking identical and a crop
 * resize scales it sensibly in both directions.
 */
export function scaleLayersTo(
  layers: readonly EditorLayer[],
  from: PixelSize,
  to: PixelSize,
): EditorLayer[] {
  if (from.width <= 0 || from.height <= 0) return [...layers];

  const scaleX = to.width / from.width;
  const scaleY = to.height / from.height;
  if (scaleX === 1 && scaleY === 1) return [...layers];

  const fontScale = Math.sqrt(scaleX * scaleY);

  return layers.map((layer) => {
    const base: EditorLayer = {
      ...layer,
      x: round(layer.x * scaleX),
      y: round(layer.y * scaleY),
      width: Math.max(1, round(layer.width * scaleX)),
      height: Math.max(1, round(layer.height * scaleY)),
    };

    if (base.kind === "text") {
      return {
        ...base,
        text: {
          ...base.text,
          fontSize: Math.max(MIN_FONT_SIZE, round(base.text.fontSize * fontScale)),
        },
      };
    }

    return {
      ...base,
      shape: { ...base.shape, strokeWidth: round(base.shape.strokeWidth * scaleX) },
    };
  });
}

/**
 * Reprojects layers when the canvas rotates or mirrors.
 *
 * The formulas are the exact inverse of each operation, so four clockwise
 * rotations or two mirrored flips return every layer to its original place.
 */
function remapLayersForAction(
  layers: readonly EditorLayer[],
  before: PixelSize,
  action: EditTransformAction,
): EditorLayer[] {
  return layers.map((layer) => {
    const { x, y, width, height } = layer;

    switch (action) {
      case "rotate-cw":
        return { ...layer, x: before.height - (y + height), y: x, width: height, height: width };
      case "rotate-ccw":
        return { ...layer, x: y, y: before.width - (x + width), width: height, height: width };
      case "flip-horizontal":
        return { ...layer, x: before.width - (x + width) };
      case "flip-vertical":
        return { ...layer, y: before.height - (y + height) };
    }
  });
}

/* -------------------------------------------------------------------------- */
/* Document operations                                                        */
/* -------------------------------------------------------------------------- */

/**
 * Applies a new crop: the crop moves in source pixels, the output becomes the
 * rotated crop size, and layers are rescaled so the layout follows the frame.
 */
export function applyCrop(doc: PhotoDocument, rect: CropRect): PhotoDocument {
  const crop = clampCrop(rect, { width: doc.sourceWidth, height: doc.sourceHeight });
  const rotated = transformedSize({ width: crop.width, height: crop.height }, doc.transform.rotation);

  return {
    ...doc,
    crop,
    outputWidth: rotated.width,
    outputHeight: rotated.height,
    layers: scaleLayersTo(doc.layers, { width: doc.outputWidth, height: doc.outputHeight }, rotated),
  };
}

/**
 * Rotates or mirrors the photo, reprojecting every layer to match.
 *
 * Each exposed action is a single quarter turn or a mirror: a quarter turn
 * swaps the output's axes (however the canvas got its current size, including
 * an earlier resize), a mirror never changes the size.
 */
export function applyTransform(
  doc: PhotoDocument,
  action: EditTransformAction,
): PhotoDocument {
  const before = { width: doc.outputWidth, height: doc.outputHeight };
  const transform = nextTransform(doc.transform, action);
  const quarterTurn = action === "rotate-cw" || action === "rotate-ccw";
  const after = quarterTurn
    ? { width: before.height, height: before.width }
    : before;

  return {
    ...doc,
    transform,
    outputWidth: after.width,
    outputHeight: after.height,
    layers: remapLayersForAction(doc.layers, before, action),
  };
}

/** Sets one adjustment (clamped to its slider bounds). */
export function setAdjustment(
  doc: PhotoDocument,
  key: keyof Adjustments,
  value: number,
): PhotoDocument {
  return { ...doc, adjustments: clampAdjustments({ ...doc.adjustments, [key]: value }) };
}

/** Applies a curated filter look over the current adjustments. */
export function applyFilterPreset(doc: PhotoDocument, presetId: string): PhotoDocument {
  return { ...doc, adjustments: applyPresetToAdjustments(presetId, doc.adjustments) };
}

/** Returns every adjustment to its neutral values. */
export function resetAdjustments(doc: PhotoDocument): PhotoDocument {
  return { ...doc, adjustments: { ...DEFAULT_ADJUSTMENTS } };
}

function toDimension(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const whole = Math.round(value);
  return whole >= 1 ? whole : null;
}

function clampOutputSize(width: number, height: number): PixelSize {
  return {
    width: Math.min(Math.max(1, width), MAX_CANVAS_SIZE),
    height: Math.min(Math.max(1, height), MAX_CANVAS_SIZE),
  };
}

/**
 * Resolves the width/height a resize form asks for.
 *
 * Unparseable input falls back to the current size, the aspect lock derives
 * the missing axis from the one that changed, and both axes are clamped to
 * the canvas limits - so this can never produce an unexportable size.
 */
export function resolveResize(
  doc: PhotoDocument,
  input: { width: unknown; height: unknown; lockAspect: boolean },
): PixelSize {
  const current = { width: doc.outputWidth, height: doc.outputHeight };
  const nextWidth = toDimension(input.width);
  const nextHeight = toDimension(input.height);

  if (input.lockAspect && current.height > 0 && current.width > 0) {
    const ratio = current.width / current.height;
    if (nextWidth !== null) return clampOutputSize(nextWidth, Math.max(1, round(nextWidth / ratio)));
    if (nextHeight !== null) return clampOutputSize(Math.max(1, round(nextHeight * ratio)), nextHeight);
    return current;
  }

  return clampOutputSize(nextWidth ?? current.width, nextHeight ?? current.height);
}

/** Resizes the output canvas exactly, rescaling the layout to match. */
export function resizeDocument(doc: PhotoDocument, width: number, height: number): PhotoDocument {
  const size = clampOutputSize(round(width), round(height));
  if (size.width === doc.outputWidth && size.height === doc.outputHeight) return doc;

  return {
    ...doc,
    outputWidth: size.width,
    outputHeight: size.height,
    layers: scaleLayersTo(
      doc.layers,
      { width: doc.outputWidth, height: doc.outputHeight },
      size,
    ),
  };
}

/* -------------------------------------------------------------------------- */
/* Layer content                                                              */
/* -------------------------------------------------------------------------- */

/** Adds a centred text layer; its id matches `newLayerId(doc)` beforehand. */
export function addTextLayer(doc: PhotoDocument): PhotoDocument {
  const fontSize = Math.min(128, Math.max(16, round(doc.outputWidth / 16)));
  const width = Math.max(1, round(doc.outputWidth * 0.7));
  const height = Math.max(1, round(fontSize * 1.4));

  const layer: TextLayer = {
    ...makeLayer("text", "Text", doc.layers.map((entry) => entry.id)),
    kind: "text",
    x: round((doc.outputWidth - width) / 2),
    y: round((doc.outputHeight - height) / 2),
    width,
    height,
    text: {
      text: "Your text",
      fontSize,
      color: "#ffffff",
      bold: true,
      italic: false,
      align: "center",
      shadow: null,
    },
  };

  return { ...doc, layers: [...doc.layers, layer] };
}

/**
 * Adds a centred shape layer of the chosen kind. Stickers (any id from
 * STICKERS) arrive square; classic shapes keep the wider box.
 */
export function addShapeLayer(doc: PhotoDocument, kind: ShapeKind): PhotoDocument {
  const sticker = getSticker(kind);
  const width = Math.max(1, Math.min(round(doc.outputWidth * 0.35), 400));
  const height = sticker ? width : Math.max(1, round(width * 0.7));

  const layer: ShapeLayer = {
    ...makeLayer("shape", shapeLabel(kind), doc.layers.map((entry) => entry.id)),
    kind: "shape",
    x: round((doc.outputWidth - width) / 2),
    y: round((doc.outputHeight - height) / 2),
    width,
    height,
    shape: {
      shape: kind,
      fill: "#7c6bff",
      stroke: "#ffffff",
      strokeWidth: 0,
    },
  };

  return { ...doc, layers: [...doc.layers, layer] };
}

/** Default display name for a shape kind (stickers use their catalog name). */
export function shapeLabel(kind: ShapeKind): string {
  if (kind === "ellipse") return "Ellipse";
  if (kind === "triangle") return "Triangle";
  const sticker = getSticker(kind);
  if (sticker) return sticker.name;
  return "Rectangle";
}

export interface LayerPatch {
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  name?: string;
  /** A text patch; `shadow` may be partial (one field at a time) or null. */
  text?: Partial<Omit<TextContent, "shadow">> & {
    shadow?: Partial<TextShadow> | null;
  };
  shape?: Partial<ShapeContent>;
}

/**
 * Merges a shadow patch over the current shadow. Each field is optional, so
 * partial edits (one slider at a time) keep the rest; unparseable numbers
 * fall back to the current value and parseable ones clamp to the slider
 * bounds. `null` clears the shadow entirely.
 */
function mergeTextShadow(
  current: TextShadow | null,
  patch: Partial<TextShadow> | null | undefined,
): TextShadow | null {
  if (patch === null) return null;

  const base = current ?? DEFAULT_TEXT_SHADOW;
  const pick = (value: number | undefined, fallback: number, min: number, max: number) =>
    value !== undefined && Number.isFinite(value)
      ? Math.min(max, Math.max(min, value))
      : fallback;

  return {
    color: typeof patch?.color === "string" ? patch.color : base.color,
    blur: pick(patch?.blur, base.blur, MIN_SHADOW_BLUR, MAX_SHADOW_BLUR),
    x: pick(patch?.x, base.x, MIN_SHADOW_OFFSET, MAX_SHADOW_OFFSET),
    y: pick(patch?.y, base.y, MIN_SHADOW_OFFSET, MAX_SHADOW_OFFSET),
  };
}

/**
 * Updates one layer's geometry and/or content. An unknown id returns the SAME
 * document, so a stale edit can never fabricate a layer. Numeric fields are
 * rounded and clamped (size at 1 px, fonts between MIN and MAX_FONT_SIZE).
 */
export function updateLayer(doc: PhotoDocument, id: string, patch: LayerPatch): PhotoDocument {
  const index = doc.layers.findIndex((layer) => layer.id === id);
  if (index === -1) return doc;

  const layer = doc.layers[index]!;

  // `kind` is deliberately excluded: letting it into the spread would widen
  // the narrowed literal below back to LayerKind and lose the discriminant.
  const geometry: Partial<Omit<EditorLayerBase, "kind">> = {};
  if (patch.x !== undefined && Number.isFinite(patch.x)) geometry.x = round(patch.x);
  if (patch.y !== undefined && Number.isFinite(patch.y)) geometry.y = round(patch.y);
  if (patch.width !== undefined && Number.isFinite(patch.width)) {
    geometry.width = Math.max(1, round(patch.width));
  }
  if (patch.height !== undefined && Number.isFinite(patch.height)) {
    geometry.height = Math.max(1, round(patch.height));
  }
  if (patch.name !== undefined) geometry.name = patch.name;

  let updated: EditorLayer;

  if (layer.kind === "text") {
    const content: Partial<Omit<TextContent, "shadow">> & {
      shadow?: Partial<TextShadow> | null;
    } = { ...(patch.text ?? {}) };

    // The shadow is merged and clamped on its own so the final TextContent
    // keeps its exact `TextShadow | null` shape (a partial patch would
    // otherwise leak `undefined` fields through the spread).
    const shadowPatch = content.shadow;
    delete content.shadow;

    if (content.fontSize !== undefined) {
      // An unparseable entry is dropped rather than allowed through as NaN.
      if (Number.isFinite(content.fontSize)) {
        content.fontSize = Math.min(
          MAX_FONT_SIZE,
          Math.max(MIN_FONT_SIZE, round(content.fontSize)),
        );
      } else {
        delete content.fontSize;
      }
    }
    if (content.text !== undefined) content.text = String(content.text);

    const shadow =
      shadowPatch === undefined
        ? layer.text.shadow
        : mergeTextShadow(layer.text.shadow, shadowPatch);

    updated = { ...layer, ...geometry, text: { ...layer.text, ...content, shadow } };
  } else {
    const content: Partial<ShapeContent> = { ...(patch.shape ?? {}) };
    if (content.strokeWidth !== undefined && Number.isFinite(content.strokeWidth)) {
      content.strokeWidth = Math.min(100, Math.max(0, round(content.strokeWidth)));
    }

    updated = { ...layer, ...geometry, shape: { ...layer.shape, ...content } };
  }

  const layers = [...doc.layers];
  layers[index] = updated;
  return { ...doc, layers };
}

/**
 * The id of the topmost layer at a canvas point - what a click should select.
 * Hidden layers and locked layers are skipped: locked means "not manipulable
 * here", which is exactly what a lock is for.
 */
export function hitTestLayers(
  doc: PhotoDocument,
  point: { x: number; y: number },
): string | null {
  for (let index = doc.layers.length - 1; index >= 0; index -= 1) {
    const layer = doc.layers[index]!;
    if (!layer.visible || layer.locked) continue;

    if (
      point.x >= layer.x &&
      point.x < layer.x + layer.width &&
      point.y >= layer.y &&
      point.y < layer.y + layer.height
    ) {
      return layer.id;
    }
  }

  return null;
}

/* -------------------------------------------------------------------------- */
/* Size presets                                                               */
/* -------------------------------------------------------------------------- */

/** A one-click canvas size for a common publishing slot. */
export interface SizePreset {
  id: string;
  label: string;
  width: number;
  height: number;
}

/** The ready-made sizes the Resize panel offers. */
export const SIZE_PRESETS: readonly SizePreset[] = [
  { id: "youtube-thumb", label: "YouTube Thumbnail", width: 1280, height: 720 },
  { id: "ig-square", label: "Instagram Square", width: 1080, height: 1080 },
  { id: "ig-portrait", label: "Instagram Portrait", width: 1080, height: 1350 },
  { id: "ig-story", label: "Instagram Story", width: 1080, height: 1920 },
];

/**
 * Applies a named size preset in one click. It is the same rescale the
 * exact-size form performs - the output becomes the preset and the layer
 * layout follows - so there is exactly one resize code path. An unknown id
 * leaves the document untouched.
 */
export function applySizePreset(doc: PhotoDocument, presetId: string): PhotoDocument {
  const preset = SIZE_PRESETS.find((entry) => entry.id === presetId);
  if (!preset) return doc;
  return resizeDocument(doc, preset.width, preset.height);
}

/* -------------------------------------------------------------------------- */
/* Photo collage                                                              */
/* -------------------------------------------------------------------------- */

/** Collage canvases are square at this size - the output every layout fills. */
export const COLLAGE_SIZE = 1600;
/** Widest gap the spacing slider allows, in output pixels. */
export const COLLAGE_GAP_MAX = 64;

export type CollageLayout = "2" | "3" | "4";

export interface CollageLayoutDef {
  id: CollageLayout;
  label: string;
}

/** The collage layouts on offer: two side-by-side, one big plus two, 2 x 2. */
export const COLLAGE_LAYOUTS: readonly CollageLayoutDef[] = [
  { id: "2", label: "2 photos" },
  { id: "3", label: "3 photos" },
  { id: "4", label: "4 photos" },
];

/** A rectangle in output pixels - a collage slot's place on the canvas. */
export interface SlotRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** How many photo slots a layout has. */
export function collageSlotCount(layout: CollageLayout): number {
  return layout === "2" ? 2 : layout === "3" ? 3 : 4;
}

/**
 * The slot rectangles for a layout on a canvas of this size, with `gap`
 * pixels of background between neighbours.
 *
 * Layouts: "2" is a vertical split, "3" is one tall slot plus two stacked
 * on the right, "4" is an even grid. The remainder of an odd division goes
 * to the far edge, so slots always tile the canvas exactly with no overlap
 * and no seam beyond the requested gap.
 */
export function collageSlotRects(
  layout: CollageLayout,
  width: number,
  height: number,
  gap: number,
): SlotRect[] {
  const g = Math.max(0, round(gap));
  const w = Math.max(1, round(width));
  const h = Math.max(1, round(height));

  if (layout === "2") {
    const left = round((w - g) / 2);
    return [
      { x: 0, y: 0, width: left, height: h },
      { x: left + g, y: 0, width: w - left - g, height: h },
    ];
  }

  if (layout === "3") {
    const left = round((w - g) / 2);
    const right = w - left - g;
    const top = round((h - g) / 2);
    return [
      { x: 0, y: 0, width: left, height: h },
      { x: left + g, y: 0, width: right, height: top },
      { x: left + g, y: top + g, width: right, height: h - top - g },
    ];
  }

  const colLeft = round((w - g) / 2);
  const colRight = w - colLeft - g;
  const rowTop = round((h - g) / 2);
  const rowBottom = h - rowTop - g;
  return [
    { x: 0, y: 0, width: colLeft, height: rowTop },
    { x: colLeft + g, y: 0, width: colRight, height: rowTop },
    { x: 0, y: rowTop + g, width: colLeft, height: rowBottom },
    { x: colLeft + g, y: rowTop + g, width: colRight, height: rowBottom },
  ];
}

/**
 * The source rectangle that covers a slot box, centre-cropped: a wide photo
 * in a square slot loses its sides, a tall one loses top and bottom, and a
 * matching aspect ratio goes in whole. Returned in source pixels, ready for
 * drawImage.
 */
export function coverRect(
  source: { width: number; height: number },
  box: { width: number; height: number },
): SlotRect {
  const srcW = Math.max(1, source.width);
  const srcH = Math.max(1, source.height);
  const boxW = Math.max(1, box.width);
  const boxH = Math.max(1, box.height);

  const scale = Math.max(boxW / srcW, boxH / srcH);
  const width = Math.min(srcW, boxW / scale);
  const height = Math.min(srcH, boxH / scale);

  return {
    x: (srcW - width) / 2,
    y: (srcH - height) / 2,
    width,
    height,
  };
}
