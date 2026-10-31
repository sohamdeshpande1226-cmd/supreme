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

export interface TextContent {
  text: string;
  fontSize: number;
  color: string;
  bold: boolean;
  italic: boolean;
  align: TextAlign;
}

export type ShapeKind = "rectangle" | "ellipse" | "triangle";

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
    },
  };

  return { ...doc, layers: [...doc.layers, layer] };
}

/** Adds a centred shape layer of the chosen kind. */
export function addShapeLayer(doc: PhotoDocument, kind: ShapeKind): PhotoDocument {
  const width = Math.max(1, Math.min(round(doc.outputWidth * 0.35), 400));
  const height = Math.max(1, round(width * 0.7));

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

/** Default display name for a shape kind. */
export function shapeLabel(kind: ShapeKind): string {
  if (kind === "ellipse") return "Ellipse";
  if (kind === "triangle") return "Triangle";
  return "Rectangle";
}

export interface LayerPatch {
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  name?: string;
  text?: Partial<TextContent>;
  shape?: Partial<ShapeContent>;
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
    const content: Partial<TextContent> = { ...(patch.text ?? {}) };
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

    updated = { ...layer, ...geometry, text: { ...layer.text, ...content } };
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
