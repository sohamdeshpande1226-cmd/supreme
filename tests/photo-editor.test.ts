/**
 * Unit tests for the Photo Studio document model (Phase 2's pure engine).
 *
 * Runs on Node's built-in test runner (no framework, no DOM) against
 * src/lib/photoEditor.ts - the same module PhotoStudio.tsx draws from, so
 * every layout number the editor shows is pinned here first.
 *
 * Focus: document creation, crop application with layer rescaling, exact
 * rotation/flip reprojection (including the four-rotation round trip),
 * adjustment and preset application, resize resolution and clamping, layer
 * creation defaults, geometry/content updates with clamps, and canvas
 * hit-testing rules (hidden and locked layers are never hit) - all
 * provider-neutral.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_ADJUSTMENTS,
  MAX_CANVAS_SIZE,
  clampCrop,
} from "../src/lib/photoLogic.ts";
import {
  PHOTO_FONT_STACK,
  SIZE_PRESETS,
  STICKERS,
  COLLAGE_LAYOUTS,
  COLLAGE_SIZE,
  DEFAULT_TEXT_SHADOW,
  MAX_SHADOW_BLUR,
  MAX_SHADOW_OFFSET,
  MIN_SHADOW_BLUR,
  MIN_SHADOW_OFFSET,
  addShapeLayer,
  addTextLayer,
  applyCrop,
  applyFilterPreset,
  applySizePreset,
  applyTransform,
  collageSlotCount,
  collageSlotRects,
  coverRect,
  createDocument,
  cropSize,
  getSticker,
  hitTestLayers,
  isStickerId,
  newLayerId,
  resizeDocument,
  resolveResize,
  resetAdjustments,
  rotatedCropSize,
  scaleLayersTo,
  setAdjustment,
  shapeLabel,
  updateLayer,
} from "../src/lib/photoEditor.ts";

/** Project root, derived from this test file's location (works on Windows). */
const ROOT = fileURLToPath(new URL("..", import.meta.url));

// ---------------------------------------------------------------------------
// Document creation
// ---------------------------------------------------------------------------

test("document: a fresh document is the whole photo, untouched", () => {
  const doc = createDocument(1920, 1080);

  assert.equal(doc.sourceWidth, 1920);
  assert.equal(doc.sourceHeight, 1080);
  assert.deepEqual(doc.crop, { x: 0, y: 0, width: 1920, height: 1080 });
  assert.deepEqual(doc.transform, { rotation: 0, flipH: false, flipV: false });
  assert.deepEqual(doc.adjustments, DEFAULT_ADJUSTMENTS);
  assert.equal(doc.outputWidth, 1920);
  assert.equal(doc.outputHeight, 1080);
  assert.deepEqual(doc.layers, []);
});

test("document: crop size and rotated crop size follow quarter turns", () => {
  const base = createDocument(1000, 800);
  const cropped = applyCrop(base, { x: 100, y: 100, width: 400, height: 300 });

  assert.deepEqual(cropSize(cropped), { width: 400, height: 300 });
  assert.deepEqual(rotatedCropSize(cropped), { width: 400, height: 300 });

  const rotated = applyTransform(cropped, "rotate-cw");
  assert.deepEqual(cropSize(rotated), { width: 400, height: 300 }, "crop stays in source pixels");
  assert.deepEqual(rotatedCropSize(rotated), { width: 300, height: 400 });
  assert.equal(rotated.outputWidth, 300);
  assert.equal(rotated.outputHeight, 400);
});

// ---------------------------------------------------------------------------
// Crop application
// ---------------------------------------------------------------------------

test("crop: applying a crop resizes the output and rescales the layout", () => {
  const doc = createDocument(1000, 800);
  const withText = addTextLayer(doc);
  const layer = withText.layers[0]!;
  assert.equal(layer.kind, "text");
  if (layer.kind !== "text") throw new Error("expected a text layer");

  const cropped = applyCrop(withText, { x: 100, y: 100, width: 500, height: 400 });

  assert.equal(cropped.outputWidth, 500, "half width -> half output");
  assert.equal(cropped.outputHeight, 400);

  const scaled = cropped.layers[0]!;
  assert.equal(scaled.x, Math.round(layer.x * 0.5));
  assert.equal(scaled.y, Math.round(layer.y * 0.5));
  assert.equal(scaled.width, Math.round(layer.width * 0.5));
  assert.equal(scaled.kind, "text");
  if (scaled.kind !== "text") throw new Error("expected the scaled text layer");

  // Font scales by the geometric mean of the two scale factors (0.5 here).
  const expectedFont = Math.max(8, Math.round(layer.text.fontSize * 0.5));
  assert.equal(scaled.text.fontSize, expectedFont);
});

test("crop: rectangles are clamped inside the source image", () => {
  const doc = createDocument(500, 400);
  const cropped = applyCrop(doc, { x: 450, y: 350, width: 200, height: 200 });
  const clamped = clampCrop({ x: 450, y: 350, width: 200, height: 200 }, { width: 500, height: 400 });

  assert.deepEqual(cropped.crop, clamped);
  assert.equal(cropped.outputWidth, clamped.width);
  assert.equal(cropped.outputHeight, clamped.height);
});

// ---------------------------------------------------------------------------
// Rotation and flip reprojection
// ---------------------------------------------------------------------------

test("transform: one clockwise rotation reprojects layers exactly", () => {
  const doc = createDocument(400, 300);
  const placed = updateLayer(addTextLayer(doc), newLayerId(doc), {
    x: 10,
    y: 20,
    width: 50,
    height: 30,
  });

  const rotated = applyTransform(placed, "rotate-cw");

  assert.equal(rotated.outputWidth, 300);
  assert.equal(rotated.outputHeight, 400);
  assert.deepEqual(
    { x: rotated.layers[0]!.x, y: rotated.layers[0]!.y, width: rotated.layers[0]!.width, height: rotated.layers[0]!.height },
    { x: 300 - (20 + 30), y: 10, width: 30, height: 50 },
  );
});

test("transform: four clockwise rotations return every layer to its place", () => {
  const doc = createDocument(400, 300);
  const id = newLayerId(doc);
  const placed = updateLayer(addTextLayer(doc), id, { x: 10, y: 20, width: 50, height: 30 });

  let round = applyTransform(placed, "rotate-cw");
  round = applyTransform(round, "rotate-cw");
  round = applyTransform(round, "rotate-cw");
  round = applyTransform(round, "rotate-cw");

  assert.equal(round.transform.rotation, 0);
  assert.equal(round.outputWidth, 400);
  assert.equal(round.outputHeight, 300);
  assert.deepEqual(round.layers, placed.layers, "layer geometry and content survive the round trip");
});

test("transform: two horizontal flips mirror back, and vertical too", () => {
  const doc = createDocument(400, 300);
  const id = newLayerId(doc);
  const placed = updateLayer(addTextLayer(doc), id, { x: 10, y: 20, width: 50, height: 30 });

  const mirroredH = applyTransform(placed, "flip-horizontal");
  assert.equal(mirroredH.layers[0]!.x, 400 - (10 + 50));
  assert.equal(mirroredH.outputWidth, 400, "mirroring never changes the canvas size");
  const backH = applyTransform(mirroredH, "flip-horizontal");
  assert.deepEqual(backH.layers, placed.layers);

  const mirroredV = applyTransform(placed, "flip-vertical");
  assert.equal(mirroredV.layers[0]!.y, 300 - (20 + 30));
  const backV = applyTransform(mirroredV, "flip-vertical");
  assert.deepEqual(backV.layers, placed.layers);
});

// ---------------------------------------------------------------------------
// Adjustments and presets
// ---------------------------------------------------------------------------

test("adjustments: values clamp to slider bounds, junk falls back neutral", () => {
  const doc = createDocument(800, 600);

  assert.equal(setAdjustment(doc, "brightness", 250).adjustments.brightness, 200);
  assert.equal(setAdjustment(doc, "contrast", -5).adjustments.contrast, 0);
  assert.equal(setAdjustment(doc, "blur", 12.5).adjustments.blur, 12.5, "blur keeps one decimal");
  assert.equal(setAdjustment(doc, "brightness", Number.NaN).adjustments.brightness, 100);
  assert.equal(doc.adjustments.brightness, 100, "the source document never mutates");
});

test("adjustments: presets layer over current values, reset restores neutral", () => {
  const bright = setAdjustment(createDocument(800, 600), "brightness", 150);
  const mono = applyFilterPreset(bright, "mono");

  assert.equal(mono.adjustments.grayscale, 100);
  assert.equal(mono.adjustments.brightness, 150, "the preset keeps the user's brightness");

  const back = resetAdjustments(mono);
  assert.deepEqual(back.adjustments, DEFAULT_ADJUSTMENTS);
});

// ---------------------------------------------------------------------------
// Resize
// ---------------------------------------------------------------------------

test("resize: exact dimensions resolve with aspect lock and clamping", () => {
  const doc = createDocument(400, 300);

  // Locked aspect: the width drives the height.
  assert.deepEqual(resolveResize(doc, { width: 800, height: 999, lockAspect: true }), {
    width: 800,
    height: 600,
  });

  // Locked aspect: an edited height derives the width.
  assert.deepEqual(resolveResize(doc, { width: null, height: 600, lockAspect: true }), {
    width: 800,
    height: 600,
  });

  // Free resize uses both edited axes...
  assert.deepEqual(resolveResize(doc, { width: 100, height: 999, lockAspect: false }), {
    width: 100,
    height: 999,
  });

  // ...and a cleared axis keeps the current value.
  assert.deepEqual(resolveResize(doc, { width: 100, height: null, lockAspect: false }), {
    width: 100,
    height: 300,
  });

  // Unparseable input falls back to the current size.
  assert.deepEqual(resolveResize(doc, { width: "wide", height: Number.NaN, lockAspect: false }), {
    width: 400,
    height: 300,
  });

  // The canvas ceiling always wins, even over the aspect lock.
  const huge = resolveResize(doc, { width: 32768, height: null, lockAspect: true });
  assert.ok(huge.width <= MAX_CANVAS_SIZE);
  assert.ok(huge.height <= MAX_CANVAS_SIZE);
});

test("resize: applying a size scales the layout, identical size is a no-op", () => {
  const doc = createDocument(400, 300);
  const id = newLayerId(doc);
  const placed = updateLayer(addTextLayer(doc), id, { x: 10, y: 20, width: 50, height: 30 });

  const bigger = resizeDocument(placed, 800, 600);
  assert.equal(bigger.outputWidth, 800);
  assert.equal(bigger.layers[0]!.x, 20);
  assert.equal(bigger.layers[0]!.y, 40);
  assert.equal(bigger.layers[0]!.width, 100);

  const same = resizeDocument(bigger, 800, 600);
  assert.equal(same, bigger, "an identical resize returns the same document");

  const clamped = resizeDocument(placed, 99_999, 100);
  assert.equal(clamped.outputWidth, MAX_CANVAS_SIZE);
});

// ---------------------------------------------------------------------------
// Layer creation
// ---------------------------------------------------------------------------

test("layers: new text layers are centred with readable defaults", () => {
  const doc = createDocument(1600, 900);
  const promisedId = newLayerId(doc);

  const withText = addTextLayer(doc);
  const layer = withText.layers[0]!;

  assert.equal(layer.id, promisedId, "the id promised before adding is the id delivered");
  assert.equal(layer.kind, "text");
  assert.equal(layer.name, "Text");
  assert.equal(layer.visible, true);
  assert.equal(layer.locked, false);
  assert.equal(layer.opacity, 1);

  assert.equal(layer.text.text, "Your text");
  assert.equal(layer.text.fontSize, 100, "1600 / 16");
  assert.equal(layer.text.align, "center");
  assert.equal(layer.text.bold, true);
  assert.equal(layer.text.color, "#ffffff");

  // Centred: x is the leftover margin on each side.
  assert.equal(layer.x, Math.round((1600 - layer.width) / 2));
  assert.equal(layer.y, Math.round((900 - layer.height) / 2));
});

test("layers: new shape kinds get distinct names and centred boxes", () => {
  const doc = createDocument(1600, 900);
  const withShape = addShapeLayer(doc, "ellipse");
  const layer = withShape.layers[0]!;

  assert.equal(layer.kind, "shape");
  assert.equal(layer.name, "Ellipse");
  assert.equal(layer.shape.shape, "ellipse");
  assert.equal(layer.shape.fill, "#7c6bff");
  assert.equal(layer.shape.strokeWidth, 0);
  assert.equal(layer.width, 400, "35% of 1600, capped at 400");
  assert.equal(layer.height, 280);
  assert.equal(layer.x, 600);
  assert.equal(newLayerId(withShape), "layer-2");

  assert.equal(shapeLabel("triangle"), "Triangle");
  assert.equal(shapeLabel("rectangle"), "Rectangle");
  assert.equal(shapeLabel("ellipse"), "Ellipse");
});

// ---------------------------------------------------------------------------
// Layer updates
// ---------------------------------------------------------------------------

test("layers: geometry patches round and clamp, unknown ids change nothing", () => {
  const doc = addTextLayer(createDocument(800, 600));
  const id = doc.layers[0]!.id;

  const moved = updateLayer(doc, id, { x: 10.6, y: -4.2, width: 0, height: 799.5 });
  assert.equal(moved.layers[0]!.x, 11);
  assert.equal(moved.layers[0]!.y, -4, "positions round, they are not clamped");
  assert.equal(moved.layers[0]!.width, 1, "a size can never reach zero");
  assert.equal(moved.layers[0]!.height, 800);

  assert.equal(updateLayer(doc, "nope", { x: 5 }), doc, "unknown id: same document reference");
});

test("layers: text content patches clamp fonts and coerce content", () => {
  const doc = addTextLayer(createDocument(800, 600));
  const id = doc.layers[0]!.id;

  const edited = updateLayer(doc, id, {
    text: { text: "Hello\nWorld", fontSize: 2 },
    name: "Greeting",
  });
  const layer = edited.layers[0]!;

  assert.equal(layer.kind, "text");
  assert.equal(layer.name, "Greeting");
  assert.equal(layer.text.text, "Hello\nWorld");
  assert.equal(layer.text.fontSize, 8, "the minimum font size");

  const huge = updateLayer(doc, id, { text: { fontSize: 99_999 } });
  assert.equal(huge.layers[0]!.kind, "text");
  if (huge.layers[0]!.kind === "text") {
    assert.equal(huge.layers[0]!.text.fontSize, 512, "the maximum font size");
  }

  // Unparseable input is ignored, never stored as NaN.
  const junk = updateLayer(doc, id, { text: { fontSize: Number.NaN } });
  const junkLayer = junk.layers[0]!;
  assert.equal(junkLayer.kind, "text");
  if (junkLayer.kind === "text") {
    assert.equal(junkLayer.text.fontSize, 50, "the original 800/16 font survives junk input");
  }
});

test("layers: shape patches clamp stroke width; wrong-kind patches are ignored", () => {
  const withShape = addShapeLayer(createDocument(800, 600), "rectangle");
  const shapeId = withShape.layers[0]!.id;
  const textDoc = addTextLayer(withShape);
  const textId = textDoc.layers[textDoc.layers.length - 1]!.id;

  const stroked = updateLayer(withShape, shapeId, { shape: { strokeWidth: -5, fill: "#101010" } });
  assert.equal(stroked.layers[0]!.kind, "shape");
  if (stroked.layers[0]!.kind === "shape") {
    assert.equal(stroked.layers[0]!.shape.strokeWidth, 0);
    assert.equal(stroked.layers[0]!.shape.fill, "#101010");
  }

  // A shape patch aimed at a text layer must not fabricate shape content.
  const untouched = updateLayer(textDoc, textId, { shape: { fill: "#000000" } });
  const textLayer = untouched.layers.find((layer) => layer.id === textId);
  assert.ok(textLayer);
  assert.equal(textLayer.kind, "text");
  if (textLayer.kind === "text") {
    assert.equal(textLayer.text.color, "#ffffff");
  }
});

// ---------------------------------------------------------------------------
// Hit testing
// ---------------------------------------------------------------------------

test("hit test: topmost visible unlocked layer wins, bounds are exact", () => {
  const doc = createDocument(400, 300);
  const first = addTextLayer(doc);
  const second = addShapeLayer(first, "rectangle");

  const shape = second.layers[1]!;
  const point = { x: shape.x + shape.width / 2, y: shape.y + shape.height / 2 };

  assert.equal(hitTestLayers(second, point), shape.id, "the stacked-top layer is hit first");
  assert.equal(hitTestLayers(second, { x: -1, y: -1 }), null, "outside the canvas");
  assert.equal(
    // y sits above the text layer, so only the edge rule can decide here.
    hitTestLayers(second, { x: shape.x + shape.width, y: shape.y + 2 }),
    null,
    "the right edge belongs to the next pixel out",
  );
});

test("hit test: hidden and locked layers are never hit", () => {
  const doc = addShapeLayer(createDocument(400, 300), "rectangle");
  const id = doc.layers[0]!.id;
  const point = { x: doc.layers[0]!.x + 5, y: doc.layers[0]!.y + 5 };

  const hidden = [...doc.layers].map((layer) => ({ ...layer, visible: false }));
  assert.equal(hitTestLayers({ ...doc, layers: hidden }, point), null);

  const locked = [...doc.layers].map((layer) => ({ ...layer, locked: true }));
  assert.equal(hitTestLayers({ ...doc, layers: locked }, point), null);
  assert.equal(hitTestLayers(doc, point), id, "and the plain document still hits");
});

// ---------------------------------------------------------------------------
// Scaling helper and neutrality
// ---------------------------------------------------------------------------

test("scale: identical sizes keep references, fonts use the axis mean", () => {
  const layer = addShapeLayer(createDocument(100, 100), "rectangle").layers[0]!;
  const kept = scaleLayersTo([layer], { width: 100, height: 100 }, { width: 100, height: 100 });
  assert.equal(kept[0], layer, "no scaling: the same layer object passes through");

  const doc = addTextLayer(createDocument(100, 100));
  const text = doc.layers[0]!;
  const [nonUniform] = scaleLayersTo([text], { width: 100, height: 100 }, { width: 200, height: 100 });

  assert.ok(nonUniform);
  if (nonUniform.kind === "text") {
    // sqrt(2 * 1) ~ 1.414 -> font 16 becomes 23.
    assert.equal(nonUniform.text.fontSize, Math.max(8, Math.round(16 * Math.sqrt(2))));
  }

  const degenerate = scaleLayersTo([layer], { width: 0, height: 0 }, { width: 50, height: 50 });
  assert.equal(degenerate[0], layer, "a zero-sized source never corrupts geometry");
});

test("photoEditor: the module source names no provider", () => {
  const source = readFileSync(path.join(ROOT, "src", "lib", "photoEditor.ts"), "utf8");
  assert.doesNotMatch(source, /gemini/i);
  assert.ok(PHOTO_FONT_STACK.includes("system-ui"), "text renders on system fonts only");
});

// ---------------------------------------------------------------------------
// Size presets (Phase 3)
// ---------------------------------------------------------------------------

test("presets: the four publishing sizes are exact and one-click", () => {
  assert.deepEqual(
    SIZE_PRESETS.map((preset) => [preset.id, preset.width, preset.height]),
    [
      ["youtube-thumb", 1280, 720],
      ["ig-square", 1080, 1080],
      ["ig-portrait", 1080, 1350],
      ["ig-story", 1080, 1920],
    ],
  );

  const doc = createDocument(400, 300);
  const preset = SIZE_PRESETS.find((entry) => entry.id === "youtube-thumb")!;
  const applied = applySizePreset(doc, preset.id);

  assert.equal(applied.outputWidth, 1280);
  assert.equal(applied.outputHeight, 720);
});

test("presets: applying one scales layers like a resize, unknown id is a no-op", () => {
  const doc = createDocument(400, 300);
  const id = newLayerId(doc);
  const placed = updateLayer(addTextLayer(doc), id, { x: 10, y: 20, width: 50, height: 30 });

  const applied = applySizePreset(placed, "ig-square");
  const manual = resizeDocument(placed, 1080, 1080);

  assert.equal(applied.outputWidth, 1080);
  assert.equal(applied.outputHeight, 1080);
  assert.deepEqual(applied.layers, manual.layers, "a preset is exactly a rescale");

  // An unknown id leaves the document untouched (same reference).
  assert.equal(applySizePreset(placed, "nope"), placed);
});

// ---------------------------------------------------------------------------
// Stickers (Phase 3)
// ---------------------------------------------------------------------------

test("stickers: the catalogue is unique, drawable and provider-neutral", () => {
  assert.ok(STICKERS.length >= 6, "at least six stickers ship");

  const ids = STICKERS.map((sticker) => sticker.id);
  assert.equal(new Set(ids).size, ids.length, "sticker ids are unique");

  for (const sticker of STICKERS) {
    assert.ok(sticker.name.length > 0, `${sticker.id} has a name`);
    // Every path is real SVG path data: starts with a moveto, no junk tokens.
    assert.match(sticker.path, /^M/, `${sticker.id} path starts with M`);
    assert.doesNotMatch(sticker.path, /[^MLHVCSQTAZ0-9.\- ]/i, `${sticker.id} path is clean`);
    assert.doesNotMatch(sticker.name, /gemini/i);
  }
});

test("stickers: lookup, kind detection and labels work off the shape layer", () => {
  assert.ok(getSticker("star"), "star resolves");
  assert.equal(getSticker("rectangle"), null, "a classic shape is not a sticker");

  assert.equal(isStickerId("heart"), true);
  assert.equal(isStickerId("ellipse"), false);

  assert.equal(shapeLabel("star"), "Star");
  assert.equal(shapeLabel("bolt"), "Bolt");
  assert.equal(shapeLabel("triangle"), "Triangle", "classic shapes keep their labels");
});

test("stickers: adding one yields a centred, square shape layer", () => {
  const doc = createDocument(1600, 900);
  const promisedId = newLayerId(doc);
  const withSticker = addShapeLayer(doc, "star");
  const layer = withSticker.layers[0]!;

  assert.equal(layer.id, promisedId);
  assert.equal(layer.kind, "shape");
  assert.equal(layer.name, "Star");
  assert.equal(layer.width, layer.height, "stickers are square");
  assert.equal(layer.width, 400, "35% of 1600, capped at 400");
  assert.equal(layer.x, Math.round((1600 - layer.width) / 2));
  assert.equal(layer.y, Math.round((900 - layer.height) / 2));
  assert.equal(layer.shape.shape, "star");
  assert.equal(layer.shape.fill, "#7c6bff");
});

// ---------------------------------------------------------------------------
// Text shadow (Phase 3)
// ---------------------------------------------------------------------------

test("shadow: new text has none; enabling one uses the documented default", () => {
  const doc = addTextLayer(createDocument(800, 600));
  const id = doc.layers[0]!.id;
  const layer = doc.layers[0]!;
  assert.equal(layer.kind, "text");
  if (layer.kind !== "text") throw new Error("expected a text layer");
  assert.equal(layer.text.shadow, null, "text starts flat");

  const enabled = updateLayer(doc, id, { text: { shadow: { ...DEFAULT_TEXT_SHADOW } } });
  const enabledLayer = enabled.layers[0]!;
  if (enabledLayer.kind !== "text") throw new Error("expected a text layer");
  assert.deepEqual(enabledLayer.text.shadow, {
    color: "#000000",
    blur: 8,
    x: 0,
    y: 3,
  });
});

test("shadow: partial patches merge field-by-field over the current value", () => {
  const doc = addTextLayer(createDocument(800, 600));
  const id = doc.layers[0]!.id;

  const coloured = updateLayer(doc, id, { text: { shadow: { color: "#ff0000" } } });
  const blurred = updateLayer(coloured, id, { text: { shadow: { blur: 20 } } });
  const layer = blurred.layers[0]!;
  if (layer.kind !== "text") throw new Error("expected a text layer");

  assert.equal(layer.text.shadow?.color, "#ff0000", "the earlier colour survives");
  assert.equal(layer.text.shadow?.blur, 20);
  assert.equal(layer.text.shadow?.x, DEFAULT_TEXT_SHADOW.x, "untouched fields keep defaults");

  // Moving only X never disturbs colour or blur.
  const moved = updateLayer(blurred, id, { text: { shadow: { x: -12 } } });
  const movedLayer = moved.layers[0]!;
  if (movedLayer.kind !== "text") throw new Error("expected a text layer");
  assert.equal(movedLayer.text.shadow?.x, -12);
  assert.equal(movedLayer.text.shadow?.color, "#ff0000");
  assert.equal(movedLayer.text.shadow?.blur, 20);
});

test("shadow: values clamp to the slider bounds, junk falls back, null clears", () => {
  const doc = addTextLayer(createDocument(800, 600));
  const id = doc.layers[0]!.id;

  const clamped = updateLayer(doc, id, {
    text: { shadow: { blur: 9999, x: -9999, y: 9999 } },
  });
  const clampedLayer = clamped.layers[0]!;
  if (clampedLayer.kind !== "text") throw new Error("expected a text layer");
  assert.equal(clampedLayer.text.shadow?.blur, MAX_SHADOW_BLUR);
  assert.equal(clampedLayer.text.shadow?.x, MIN_SHADOW_OFFSET);
  assert.equal(clampedLayer.text.shadow?.y, MAX_SHADOW_OFFSET);

  // Negative blur floors at the minimum rather than going invalid.
  const floored = updateLayer(doc, id, { text: { shadow: { blur: -5 } } });
  const flooredLayer = floored.layers[0]!;
  if (flooredLayer.kind !== "text") throw new Error("expected a text layer");
  assert.equal(flooredLayer.text.shadow?.blur, MIN_SHADOW_BLUR);

  // An unparseable number keeps the current value, never NaN.
  const junk = updateLayer(clamped, id, { text: { shadow: { blur: Number.NaN } } });
  const junkLayer = junk.layers[0]!;
  if (junkLayer.kind !== "text") throw new Error("expected a text layer");
  assert.equal(junkLayer.text.shadow?.blur, MAX_SHADOW_BLUR);

  // A shadow patch aimed at a shape layer never fabricates text content.
  const shaped = addShapeLayer(createDocument(400, 300), "rectangle");
  const shapeId = shaped.layers[0]!.id;
  const ignored = updateLayer(shaped, shapeId, { text: { shadow: { blur: 10 } } });
  const ignoredLayer = ignored.layers[0]!;
  assert.equal(ignoredLayer.kind, "shape");
  if (ignoredLayer.kind === "shape") {
    assert.equal("text" in ignoredLayer, false, "no text content is invented on a shape");
    assert.equal(ignoredLayer.shape.shape, "rectangle");
  }

  // null turns the shadow off.
  const cleared = updateLayer(doc, id, { text: { shadow: null } });
  const clearedLayer = cleared.layers[0]!;
  if (clearedLayer.kind !== "text") throw new Error("expected a text layer");
  assert.equal(clearedLayer.text.shadow, null);
});

// ---------------------------------------------------------------------------
// Collage (Phase 3)
// ---------------------------------------------------------------------------

test("collage: layouts declare their slot counts", () => {
  assert.deepEqual(
    COLLAGE_LAYOUTS.map((layout) => [layout.id, collageSlotCount(layout.id)]),
    [
      ["2", 2],
      ["3", 3],
      ["4", 4],
    ],
  );
});

test("collage: slot rects tile the square exactly, with gap respected", () => {
  for (const layout of ["2", "3", "4"] as const) {
    for (const gap of [0, 12, 64]) {
      const rects = collageSlotRects(layout, COLLAGE_SIZE, COLLAGE_SIZE, gap);
      assert.equal(rects.length, collageSlotCount(layout), `${layout}/${gap} slot count`);

      // Every rect stays inside the canvas.
      for (const rect of rects) {
        assert.ok(rect.x >= 0 && rect.y >= 0, `${layout}/${gap} non-negative origin`);
        assert.ok(rect.width > 0 && rect.height > 0, `${layout}/${gap} positive size`);
        assert.ok(rect.x + rect.width <= COLLAGE_SIZE, `${layout}/${gap} right edge inside`);
        assert.ok(rect.y + rect.height <= COLLAGE_SIZE, `${layout}/${gap} bottom edge inside`);
      }

      // No two rects overlap: for each pair, they are separated on X or Y.
      for (let a = 0; a < rects.length; a += 1) {
        for (let b = a + 1; b < rects.length; b += 1) {
          const ra = rects[a]!;
          const rb = rects[b]!;
          const overlapX = ra.x < rb.x + rb.width && rb.x < ra.x + ra.width;
          const overlapY = ra.y < rb.y + rb.height && rb.y < ra.y + ra.height;
          assert.ok(!(overlapX && overlapY), `${layout}/${gap} rects ${a} and ${b} do not overlap`);
        }
      }

      // Covered area plus gaps accounts for the whole square (within rounding).
      const covered = rects.reduce((sum, rect) => sum + rect.width * rect.height, 0);
      const gapArea = COLLAGE_SIZE * COLLAGE_SIZE - covered;
      const maxGapArea = (rects.length + 2) * COLLAGE_SIZE * gap;
      assert.ok(gapArea >= 0, `${layout}/${gap} no negative gap`);
      assert.ok(gapArea <= maxGapArea, `${layout}/${gap} gap stays small`);
    }
  }
});

test("collage: a wider gap always shrinks total photo area", () => {
  const tight = collageSlotRects("4", COLLAGE_SIZE, COLLAGE_SIZE, 0);
  const loose = collageSlotRects("4", COLLAGE_SIZE, COLLAGE_SIZE, 40);

  const area = (rects: { width: number; height: number }[]) =>
    rects.reduce((sum, rect) => sum + rect.width * rect.height, 0);

  assert.ok(area(loose) < area(tight), "more spacing means less photo");
});

test("collage: coverRect centre-crops a photo to fill its slot", () => {
  // A wide photo in a square slot loses its sides, keeping full height.
  const wide = coverRect({ width: 400, height: 200 }, { width: 100, height: 100 });
  assert.equal(wide.height, 200, "full source height is used");
  assert.equal(wide.width, 200, "width is trimmed to a square");
  assert.equal(wide.x, 100, "the crop is centred horizontally");
  assert.equal(wide.y, 0);

  // A tall photo in a wide slot loses its top and bottom, keeping full width.
  const tall = coverRect({ width: 200, height: 400 }, { width: 100, height: 50 });
  assert.equal(tall.width, 200, "full source width is used");
  assert.equal(tall.height, 100, "height trimmed to the 2:1 slot");
  assert.equal(tall.y, 150, "the crop is centred vertically");

  // A photo already matching the slot goes in whole.
  const square = coverRect({ width: 300, height: 300 }, { width: 100, height: 100 });
  assert.deepEqual(square, { x: 0, y: 0, width: 300, height: 300 });

  // Degenerate sizes never divide by zero or return a negative box.
  const tiny = coverRect({ width: 0, height: 0 }, { width: 0, height: 0 });
  assert.ok(tiny.width > 0 && tiny.height > 0);
  assert.ok(tiny.x >= 0 && tiny.y >= 0);
});
