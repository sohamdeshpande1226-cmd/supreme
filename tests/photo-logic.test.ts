/**
 * Unit tests for the Photo Studio editor's pure logic (Phase 1).
 *
 * Runs on Node's built-in test runner (no framework, no DOM) against
 * src/lib/photoLogic.ts - the same module the future editor component,
 * any server route validating editor payloads, and these tests all share.
 *
 * Focus: dimension validation (16384 px per side + megapixel budget), crop
 * clamping and aspect constraints with real numbers, rotation/flip
 * transforms, adjustment clamping and the exact canvas filter strings, layer
 * operations including their same-reference no-op contract, the bounded
 * undo/redo history with slider coalescing, and export format/quality
 * validation with honest warnings - all provider-neutral.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  ADJUSTMENT_META,
  ASPECT_PRESETS,
  DEFAULT_ADJUSTMENTS,
  DEFAULT_EXPORT_SETTINGS,
  DEFAULT_HISTORY_LIMIT,
  EXPORT_FORMATS,
  FILTER_PRESETS,
  IDENTITY_TRANSFORM,
  LAYER_KINDS,
  MAX_CANVAS_SIZE,
  MAX_TOTAL_PIXELS,
  MIN_CROP_SIZE,
  applyPreset,
  buildFilterString,
  canRedo,
  canUndo,
  commitHistory,
  clampAdjustments,
  clampCrop,
  clampDimensionsToMax,
  clampQuality,
  constrainCropToAspect,
  createHistory,
  cropArea,
  cropCenter,
  defaultCrop,
  exportFileName,
  exportMimeFor,
  exportWarnings,
  getAspectPreset,
  getExportFormat,
  getLayer,
  isDefaultAdjustments,
  isExportFormat,
  isIdentityTransform,
  isKnownAspect,
  isLayerEditable,
  makeLayer,
  makeLayerId,
  matchPreset,
  megapixelsOf,
  formatMegapixels,
  moveLayer,
  nextTransform,
  normalizeRotation,
  redoHistory,
  removeLayer,
  reorderLayer,
  replacePresent,
  setLayerLocked,
  setLayerOpacity,
  setLayerVisible,
  topVisibleLayer,
  transformedSize,
  undoHistory,
  validateExportSettings,
  validateImageDimensions,
} from "../src/lib/photoLogic.ts";

// ---------------------------------------------------------------------------
// Image dimensions
// ---------------------------------------------------------------------------

test("dimensions: valid sizes pass, including the largest legal square", () => {
  assert.equal(validateImageDimensions({ width: 1, height: 1 }).ok, true);
  assert.equal(validateImageDimensions({ width: 4000, height: 3000 }).ok, true);
  // 8000 x 8000 = exactly the 64 MP budget.
  assert.equal(validateImageDimensions({ width: 8000, height: 8000 }).ok, true);
  // A single-side maximum with a small other side stays inside both limits.
  assert.equal(validateImageDimensions({ width: MAX_CANVAS_SIZE, height: 1000 }).ok, true);
});

test("dimensions: the per-side ceiling is enforced with the limit named", () => {
  const result = validateImageDimensions({ width: MAX_CANVAS_SIZE + 1, height: 10 });

  assert.equal(result.ok, false);
  assert.equal(result.ok === false && result.error.includes(String(MAX_CANVAS_SIZE)), true);
  assert.match(result.ok === false ? result.error : "", /maximum supported size/);
});

test("dimensions: the megapixel budget catches huge-but-square-in-range sizes", () => {
  // 16384 x 16384 fits the per-side rule but is 268 MP - refused honestly.
  const result = validateImageDimensions({ width: 16384, height: 16384 });

  assert.equal(result.ok, false);
  assert.match(result.ok === false ? result.error : "", /megapixel/);
});

test("dimensions: zero, negative, fractional and non-finite sizes are refused", () => {
  assert.equal(validateImageDimensions({ width: 0, height: 100 }).ok, false);
  assert.equal(validateImageDimensions({ width: -5, height: 100 }).ok, false);
  assert.equal(validateImageDimensions({ width: 3.5, height: 100 }).ok, false);
  assert.equal(validateImageDimensions({ width: Number.NaN, height: 100 }).ok, false);
  assert.equal(validateImageDimensions({ width: Infinity, height: 100 }).ok, false);

  const result = validateImageDimensions({ width: 3.5, height: 100 });
  assert.match(result.ok === false ? result.error : "", /whole numbers/);
});

test("dimensions: megapixels are computed and formatted for messages", () => {
  assert.equal(megapixelsOf({ width: 1000, height: 1000 }), 1);
  assert.equal(megapixelsOf({ width: 4000, height: 3000 }), 12);
  assert.equal(formatMegapixels({ width: 4000, height: 3000 }), "12.0 megapixels");
  assert.equal(formatMegapixels({ width: 1000, height: 1000 }), "1.0 megapixels");
});

test("dimensions: over-large sizes are scaled down, not rejected, when asked", () => {
  const fine = clampDimensionsToMax({ width: 1920, height: 1080 });
  assert.deepEqual(fine, { width: 1920, height: 1080, scaled: false });

  // Side-limited: exactly halving to the ceiling (binary-exact factor).
  const sideLimited = clampDimensionsToMax({ width: 32768, height: 1000 });
  assert.equal(sideLimited.width, MAX_CANVAS_SIZE);
  assert.equal(sideLimited.height, 500);
  assert.equal(sideLimited.scaled, true);

  // Budget-limited:200 MP must come down to the64 MP budget.
  const budgetLimited = clampDimensionsToMax({ width: 20000, height: 10000 });
  assert.equal(budgetLimited.scaled, true);
  assert.ok(budgetLimited.width * budgetLimited.height <= MAX_TOTAL_PIXELS);
  assert.ok(budgetLimited.width <= MAX_CANVAS_SIZE);
  assert.ok(budgetLimited.height <= MAX_CANVAS_SIZE);
  // Aspect ratio is preserved to within a rounding pixel.
  assert.ok(Math.abs(budgetLimited.width / budgetLimited.height - 2) < 0.01);
});

// ---------------------------------------------------------------------------
// Crop
// ---------------------------------------------------------------------------

test("crop: aspect presets are unique and honest about free-form", () => {
  const ids = ASPECT_PRESETS.map((preset) => preset.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(ids[0], "free");

  for (const preset of ASPECT_PRESETS) {
    assert.ok(preset.label.trim().length > 0);
    if (preset.id === "free") assert.equal(preset.ratio, null);
    else assert.ok(typeof preset.ratio === "number" && preset.ratio > 0);
  }

  assert.equal(isKnownAspect("16:9"), true);
  assert.equal(isKnownAspect("21:9"), false);
  assert.equal(getAspectPreset("nope").id, "free");
});

test("crop: the default crop is the whole image", () => {
  assert.deepEqual(defaultCrop({ width: 1920, height: 1080 }), {
    x: 0,
    y: 0,
    width: 1920,
    height: 1080,
  });
});

test("crop: clamping keeps rectangles whole, in bounds and never empty", () => {
  const size = { width: 1920, height: 1080 };

  // Past the right/bottom edges: pulled back inside.
  assert.deepEqual(clampCrop({ x: 1900, y: 1000, width: 100, height: 200 }, size), {
    x: 1820,
    y: 880,
    width: 100,
    height: 200,
  });

  // Negative origins and oversized rects.
  assert.deepEqual(clampCrop({ x: -20, y: -5, width: 5000, height: 9 }, size), {
    x: 0,
    y: 0,
    width: 1920,
    height: 9,
  });

  // Zero and broken numbers cannot poison the maths.
  const degenerate = clampCrop({ x: Number.NaN, y: 0, width: 0, height: Number.NaN }, size);
  assert.equal(degenerate.width, MIN_CROP_SIZE);
  assert.equal(degenerate.height, 1080);
  assert.equal(degenerate.x, 0);
});

test("crop: centre and area helpers do the plain geometry", () => {
  assert.deepEqual(cropCenter({ x: 0, y: 0, width: 100, height: 50 }), { x: 50, y: 25 });
  assert.equal(cropArea({ x: 0, y: 0, width: 100, height: 50 }), 5000);
});

test("crop: constraining to 16:9 on a square crop shrinks height, keeps centre", () => {
  const size = { width: 100, height: 100 };
  const result = constrainCropToAspect(defaultCrop(size), 16 / 9, size);

  assert.deepEqual(result, { x: 0, y: 22, width: 100, height: 56 });
  // Within one pixel of the requested ratio (whole-pixel rounding).
  assert.ok(Math.abs(result.width / result.height - 16 / 9) < 0.02);
});

test("crop: constraining to portrait ratios shrinks the width instead", () => {
  const size = { width: 100, height: 100 };

  assert.deepEqual(constrainCropToAspect(defaultCrop(size), 9 / 16, size), {
    x: 22,
    y: 0,
    width: 56,
    height: 100,
  });

  //1:1 inside a 200x100 image: height caps it, width follows.
  assert.deepEqual(constrainCropToAspect(defaultCrop({ width: 200, height: 100 }), 1, { width: 200, height: 100 }), {
    x: 50,
    y: 0,
    width: 100,
    height: 100,
  });
});

test("crop: a small crop changes as little as possible to match the ratio", () => {
  const size = { width: 100, height: 100 };
  const result = constrainCropToAspect({ x: 40, y: 40, width: 20, height: 20 }, 16 / 9, size);

  assert.deepEqual(result, { x: 40, y: 45, width: 20, height: 11 });
});

test("crop: a null or invalid ratio means clamp-only", () => {
  const size = { width: 100, height: 100 };
  const crop = { x: 10, y: 10, width: 50, height: 50 };

  assert.deepEqual(constrainCropToAspect(crop, null, size), clampCrop(crop, size));
  assert.deepEqual(constrainCropToAspect(crop, Number.NaN, size), clampCrop(crop, size));
  assert.deepEqual(constrainCropToAspect(crop, 0, size), clampCrop(crop, size));
});

// ---------------------------------------------------------------------------
// Rotation and flip
// ---------------------------------------------------------------------------

test("transform: angles snap to quarter turns, invalid input becomes 0", () => {
  assert.equal(normalizeRotation(0), 0);
  assert.equal(normalizeRotation(90), 90);
  assert.equal(normalizeRotation(450), 90);
  assert.equal(normalizeRotation(-90), 270);
  assert.equal(normalizeRotation(359), 0);
  assert.equal(normalizeRotation(Number.NaN), 0);
});

test("transform: quarter turns swap the display size, flips do not", () => {
  const size = { width: 1920, height: 1080 };

  assert.deepEqual(transformedSize(size, 0), { width: 1920, height: 1080 });
  assert.deepEqual(transformedSize(size, 90), { width: 1080, height: 1920 });
  assert.deepEqual(transformedSize(size, 180), { width: 1920, height: 1080 });
  assert.deepEqual(transformedSize(size, 270), { width: 1080, height: 1920 });
});

test("transform: rotation accumulates in both directions and wraps", () => {
  let state = IDENTITY_TRANSFORM;

  state = nextTransform(state, "rotate-cw");
  assert.equal(state.rotation, 90);
  state = nextTransform(state, "rotate-cw");
  state = nextTransform(state, "rotate-cw");
  assert.equal(state.rotation, 270);
  state = nextTransform(state, "rotate-cw");
  assert.equal(state.rotation, 0, "four clockwise turns return to start");

  state = nextTransform(state, "rotate-ccw");
  assert.equal(state.rotation, 270, "one counter-clockwise turn from0 is270");
});

test("transform: flips toggle their axis, reset returns identity", () => {
  let state = nextTransform(IDENTITY_TRANSFORM, "flip-horizontal");
  assert.equal(state.flipH, true);
  state = nextTransform(state, "flip-horizontal");
  assert.equal(state.flipH, false, "a second flip mirrors back");

  state = nextTransform(state, "flip-vertical");
  assert.equal(state.flipV, true);
  assert.equal(isIdentityTransform(state), false);

  state = nextTransform(state, "reset");
  assert.deepEqual(state, IDENTITY_TRANSFORM);
  assert.equal(isIdentityTransform(state), true);
});

// ---------------------------------------------------------------------------
// Adjustments and filter presets
// ---------------------------------------------------------------------------

test("adjustments: sliders are bounded, coerced and defaulted safely", () => {
  assert.deepEqual(clampAdjustments({}), DEFAULT_ADJUSTMENTS);
  assert.equal(clampAdjustments({ brightness: 250 }).brightness, 200);
  assert.equal(clampAdjustments({ brightness: -10 }).brightness, 0);
  assert.equal(clampAdjustments({ saturate: "120" }).saturate, 120, "slider strings coerce");
  assert.equal(clampAdjustments({ hueRotate: 400 }).hueRotate, 360);
  assert.equal(clampAdjustments({ blur: 3.33 }).blur, 3.3, "blur keeps one decimal");
  assert.equal(clampAdjustments({ brightness: Number.NaN }).brightness, 100);
  assert.equal(clampAdjustments({ brightness: null }).brightness, 100);
  assert.equal(clampAdjustments({ brightness: 150, mystery: 9 } as never).contrast, 100);
});

test("adjustments: default detection is exact", () => {
  assert.equal(isDefaultAdjustments(DEFAULT_ADJUSTMENTS), true);
  assert.equal(isDefaultAdjustments({ ...DEFAULT_ADJUSTMENTS, contrast: 101 }), false);
});

test("filters: the filter string is exactly what the canvas accepts", () => {
  assert.equal(buildFilterString(DEFAULT_ADJUSTMENTS), "none");

  assert.equal(buildFilterString({ ...DEFAULT_ADJUSTMENTS, grayscale: 100 }), "grayscale(100%)");

  const mixed = {
    ...DEFAULT_ADJUSTMENTS,
    brightness: 120,
    contrast: 90,
    saturate: 140,
    hueRotate: 90,
    blur: 2,
  };
  assert.equal(
    buildFilterString(mixed),
    "brightness(120%) contrast(90%) saturate(140%) hue-rotate(90deg) blur(2px)",
  );
});

test("filters: every adjustment meta is complete and in range", () => {
  const ids = ADJUSTMENT_META.map((meta) => meta.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(ids.length, Object.keys(DEFAULT_ADJUSTMENTS).length);

  for (const meta of ADJUSTMENT_META) {
    assert.ok(meta.cssName.length > 0);
    assert.ok(meta.label.length > 0);
    assert.ok(meta.min < meta.max);
    assert.ok(DEFAULT_ADJUSTMENTS[meta.id] >= meta.min && DEFAULT_ADJUSTMENTS[meta.id] <= meta.max);
    assert.ok(meta.decimals === 0 || meta.decimals === 1);
  }
});

test("filters: presets are unique, and applying one merges over the base", () => {
  const ids = FILTER_PRESETS.map((preset) => preset.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(ids.length, 6);

  assert.deepEqual(applyPreset("original"), DEFAULT_ADJUSTMENTS);
  assert.equal(applyPreset("mono").grayscale, 100);
  assert.equal(applyPreset("mono").brightness, 100);
  assert.equal(applyPreset("vivid").saturate, 140);
  assert.equal(applyPreset("vivid").contrast, 110);

  // A preset keeps the base's other settings (user brightness survives Mono).
  const kept = applyPreset("mono", { ...DEFAULT_ADJUSTMENTS, brightness: 150 });
  assert.equal(kept.brightness, 150);
  assert.equal(kept.grayscale, 100);

  // Unknown ids leave the base untouched.
  assert.deepEqual(applyPreset("no-such-look"), DEFAULT_ADJUSTMENTS);
});

test("filters: the active look is recognised back as a preset chip", () => {
  assert.equal(matchPreset(DEFAULT_ADJUSTMENTS), "original");
  assert.equal(matchPreset(applyPreset("mono")), "mono");
  assert.equal(matchPreset(applyPreset("dramatic")), "dramatic");
  assert.equal(
    matchPreset(clampAdjustments({ grayscale: 100, brightness: 150 })),
    "custom",
    "a mixed set is honestly custom",
  );
});

// ---------------------------------------------------------------------------
// Layers
// ---------------------------------------------------------------------------

test("layers: kinds are fixed and ids never collide", () => {
  assert.deepEqual([...LAYER_KINDS], ["image", "text", "shape"]);

  assert.equal(makeLayerId([]), "layer-1");
  assert.equal(makeLayerId(["layer-1"]), "layer-2");
  assert.equal(makeLayerId(["layer-1", "layer-3"]), "layer-2", "first free slot wins");
  assert.equal(makeLayerId(["layer-1", "layer-2", "layer-3"]), "layer-4");
});

test("layers: new layers start visible, unlocked, opaque and named", () => {
  const layer = makeLayer("text", "  Title  ", ["layer-1"]);

  assert.equal(layer.id, "layer-2");
  assert.equal(layer.kind, "text");
  assert.equal(layer.name, "Title", "names are trimmed");
  assert.equal(layer.visible, true);
  assert.equal(layer.locked, false);
  assert.equal(layer.opacity, 1);
  assert.equal(isLayerEditable(layer), true);

  assert.equal(makeLayer("shape", "   ", []).name, "shape layer", "blank names get a default");
});

test("layers: reordering moves items and clamps, refusing locked and unknown", () => {
  const a = makeLayer("image", "a", []);
  const b = makeLayer("text", "b", ["layer-1"]);
  const c = makeLayer("shape", "c", ["layer-1", "layer-2"]);
  const layers = [a, b, c];

  assert.deepEqual(moveLayer(layers, a.id, 2).map((l) => l.name), ["b", "c", "a"]);
  assert.deepEqual(reorderLayer(layers, a.id, "up").map((l) => l.name), ["b", "a", "c"]);
  assert.deepEqual(moveLayer(layers, a.id, 99).map((l) => l.name), ["b", "c", "a"], "clamped to top");

  assert.equal(moveLayer(layers, "ghost", 0), layers, "unknown id: same reference");
  assert.equal(moveLayer(layers, a.id, 0), layers, "already there: same reference");

  const locked = setLayerLocked(layers, a.id, true);
  assert.equal(moveLayer(locked, a.id, 2), locked, "locked layers cannot be moved");

  assert.equal(reorderLayer(layers, c.id, "up"), layers, "top layer up: same reference");
  assert.equal(reorderLayer(layers, a.id, "down"), layers, "bottom layer down: same reference");
});

test("layers: remove, visibility and locking with honest no-ops", () => {
  const a = makeLayer("image", "a", []);
  const b = makeLayer("text", "b", ["layer-1"]);
  const layers = [a, b];

  assert.deepEqual(removeLayer(layers, a.id).map((l) => l.id), [b.id]);
  assert.equal(removeLayer(layers, "ghost"), layers);
  assert.equal(getLayer(layers, b.id)?.name, "b");
  assert.equal(getLayer(layers, "ghost"), undefined);

  assert.equal(setLayerVisible(layers, b.id, false)[1]?.visible, false);
  const hidden = setLayerVisible(layers, b.id, false);
  assert.equal(setLayerVisible(hidden, b.id, false), hidden, "same value: same reference");

  const locked = setLayerLocked(layers, a.id, true);
  assert.equal(locked[0]?.locked, true);
  assert.equal(setLayerLocked(locked, a.id, true), locked);
  assert.equal(isLayerEditable(locked[0]!), false);
});

test("layers: opacity clamps to 0..1, rounds to two decimals, honours locks", () => {
  const a = makeLayer("image", "a", []);
  const layers = [a];

  assert.equal(setLayerOpacity(layers, a.id, 2)[0]?.opacity, 1);
  assert.equal(setLayerOpacity(layers, a.id, -1)[0]?.opacity, 0);
  assert.equal(setLayerOpacity(layers, a.id, 0.567)[0]?.opacity, 0.57);
  assert.equal(setLayerOpacity(layers, a.id, Number.NaN), layers, "non-finite: same reference");
  assert.equal(setLayerOpacity(layers, a.id, 1), layers, "unchanged value: same reference");
  assert.equal(setLayerOpacity(layers, "ghost", 0.5), layers);

  const locked = setLayerLocked(layers, a.id, true);
  assert.equal(setLayerOpacity(locked, a.id, 0.5), locked, "locked layers keep their opacity");
});

test("layers: the topmost visible layer wins the canvas hit", () => {
  const a = makeLayer("image", "a", []);
  const b = makeLayer("text", "b", ["layer-1"]);
  const c = makeLayer("shape", "c", ["layer-1", "layer-2"]);

  assert.equal(topVisibleLayer([a, b, c])?.id, c.id);

  const hiddenTop = setLayerVisible([a, b, c], c.id, false);
  assert.equal(topVisibleLayer(hiddenTop)?.id, b.id, "hidden top layer is skipped");

  const onlyBaseLeft = setLayerVisible(hiddenTop, b.id, false);
  assert.equal(topVisibleLayer(onlyBaseLeft)?.id, a.id);

  const allHidden = setLayerVisible(onlyBaseLeft, a.id, false);
  assert.equal(topVisibleLayer(allHidden), undefined);
});

// ---------------------------------------------------------------------------
// Undo / redo history
// ---------------------------------------------------------------------------

test("history: starts with nothing to undo or redo", () => {
  const history = createHistory({ v: 0 });

  assert.equal(canUndo(history), false);
  assert.equal(canRedo(history), false);
  assert.equal(history.limit, DEFAULT_HISTORY_LIMIT);
  assert.equal(history.lastCommitKey, null);
});

test("history: commits push, move the present and clear the redo fork", () => {
  let history = createHistory({ v: 0 });
  history = commitHistory(history, { v: 1 });
  history = commitHistory(history, { v: 2 });

  assert.deepEqual(history.present, { v: 2 });
  assert.equal(history.past.length, 2);
  assert.deepEqual(history.future, []);
});

test("history: committing the identical snapshot is a no-op", () => {
  const snapshot = { v: 1 };
  let history = createHistory({ v: 0 });
  history = commitHistory(history, snapshot);

  const same = commitHistory(history, snapshot);
  assert.equal(same, history, "identical present: same reference");
});

test("history: coalescing collapses a slider drag into one undo step", () => {
  let history = createHistory<{ brightness: number; contrast: number }>({
    brightness: 100,
    contrast: 100,
  });
  history = commitHistory(history, { brightness: 110, contrast: 100 }, "brightness");
  history = commitHistory(history, { brightness: 120, contrast: 100 }, "brightness");
  history = commitHistory(history, { brightness: 130, contrast: 100 }, "brightness");

  assert.equal(history.present.brightness, 130);
  assert.equal(history.past.length, 1, "three drags, one undo entry");

  history = commitHistory(history, { brightness: 130, contrast: 90 }, "contrast");
  assert.equal(history.past.length, 2, "a different key pushes its own step");

  history = undoHistory(history);
  assert.equal(history.present.brightness, 130);
  assert.equal(history.present.contrast, 100, "undo steps back past the contrast change");
});

test("history: an undo then a commit with the old key must still push", () => {
  let history = createHistory({ v: 0 });
  history = commitHistory(history, { v: 1 }, "same-key");
  history = undoHistory(history);

  assert.equal(history.lastCommitKey, null, "undo forgets the coalesce key");

  history = commitHistory(history, { v: 9 }, "same-key");
  // After the undo the old step sits in FUTURE, so a pushing commit grows
  // past from 0 to 1 (coalescing would have left past empty) and forks the
  // redo away.
  assert.equal(history.past.length, 1, "the post-undo commit pushes, never coalesces");
  assert.equal(canRedo(history), false, "the new commit clears the redo fork");
});

test("history: the limit trims the OLDEST steps", () => {
  let history = createHistory({ v: 0 }, 3);
  for (let v = 1; v <= 5; v += 1) history = commitHistory(history, { v });

  assert.equal(history.past.length, 3);

  history = undoHistory(history);
  history = undoHistory(history);
  history = undoHistory(history);
  assert.deepEqual(history.present, { v: 2 }, "oldest surviving snapshot is v2 (v0/v1 were trimmed)");
  assert.equal(canUndo(history), false);
});

test("history: undo and redo walk the snapshots, no-ops return the same history", () => {
  let history = createHistory({ v: 0 });
  history = commitHistory(history, { v: 1 });
  history = commitHistory(history, { v: 2 });

  history = undoHistory(history);
  assert.deepEqual(history.present, { v: 1 });
  assert.equal(canRedo(history), true);

  history = redoHistory(history);
  assert.deepEqual(history.present, { v: 2 });
  assert.equal(canRedo(history), false);
});

test("history: empty undo and redo return the exact same history object", () => {
  const fresh = createHistory({ v: 0 });
  assert.equal(undoHistory(fresh), fresh);

  const committed = commitHistory(fresh, { v: 1 });
  assert.equal(redoHistory(committed), committed);
});

test("history: replacePresent edits without creating an undo step", () => {
  let history = createHistory({ v: 0 });
  history = commitHistory(history, { v: 1 });

  const before = history.past.length;
  history = replacePresent(history, { v: 2 });

  assert.equal(history.past.length, before, "past untouched");
  assert.deepEqual(history.present, { v: 2 });
  assert.equal(replacePresent(history, history.present), history, "same value: same reference");
});

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

test("export: the three formats carry honest capabilities", () => {
  const ids = EXPORT_FORMATS.map((meta) => meta.id);
  assert.deepEqual(ids, ["png", "jpeg", "webp"]);

  const png = getExportFormat("png")!;
  assert.equal(png.supportsTransparency, true);
  assert.equal(png.usesQuality, false);
  assert.equal(png.mimeType, "image/png");

  const jpeg = getExportFormat("jpeg")!;
  assert.equal(jpeg.extension, ".jpg", "JPEG exports get the familiar .jpg");
  assert.equal(jpeg.supportsTransparency, false);
  assert.equal(jpeg.usesQuality, true);

  const webp = getExportFormat("webp")!;
  assert.equal(webp.supportsTransparency, true);
  assert.equal(webp.usesQuality, true);

  assert.equal(isExportFormat("png"), true);
  assert.equal(isExportFormat("gif"), false);
  assert.equal(getExportFormat("gif"), null);
});

test("export: quality clamps into the real range, junk becomes the default", () => {
  assert.equal(clampQuality(0.5), 0.5);
  assert.equal(clampQuality(2), 1);
  assert.equal(clampQuality(0), 0.1);
  assert.equal(clampQuality("0.8"), 0.8);
  assert.equal(clampQuality(Number.NaN), DEFAULT_EXPORT_SETTINGS.quality);
  assert.equal(clampQuality(undefined), DEFAULT_EXPORT_SETTINGS.quality);
});

test("export: settings validation rejects unknown formats, clamps quality", () => {
  const fallback = validateExportSettings({ format: "png" });
  assert.equal(fallback.ok, true);
  assert.deepEqual(fallback.ok && fallback.settings, DEFAULT_EXPORT_SETTINGS);

  const lossy = validateExportSettings({ format: "jpeg", quality: 0.8 });
  assert.deepEqual(lossy.ok && lossy.settings, { format: "jpeg", quality: 0.8 });

  const clamped = validateExportSettings({ format: "webp", quality: 5 });
  assert.deepEqual(clamped.ok && clamped.settings, { format: "webp", quality: 1 });

  const unknown = validateExportSettings({ format: "gif" });
  assert.equal(unknown.ok, false);
  assert.match(unknown.ok === false ? unknown.error : "", /PNG, JPEG or WebP/);

  const badQuality = validateExportSettings({ format: "png", quality: "high" });
  assert.equal(badQuality.ok, false);

  assert.equal(validateExportSettings(null).ok, false);
  assert.equal(validateExportSettings("png").ok, false);
});

test("export: file names swap extensions and survive blank base names", () => {
  assert.equal(exportMimeFor("jpeg"), "image/jpeg");
  assert.equal(exportFileName("photo.png", "jpeg"), "photo.jpg");
  assert.equal(exportFileName("my.file.webp", "png"), "my.file.png");
  assert.equal(exportFileName("   ", "webp"), "photo.webp");
  assert.equal(exportFileName("", "png"), "photo.png");
});

test("export: warnings are honest about lost transparency and upscales", () => {
  const base = { hasAlpha: false, sourceWidth: 1000, sourceHeight: 1000, outputWidth: 1000, outputHeight: 1000 };

  assert.deepEqual(exportWarnings({ format: "png", quality: 1 }, base), []);

  const jpegAlpha = exportWarnings({ format: "jpeg", quality: 0.9 }, { ...base, hasAlpha: true });
  assert.equal(jpegAlpha.length, 1);
  assert.match(jpegAlpha[0]!, /transparency/);

  // PNG keeps transparency silently.
  assert.deepEqual(exportWarnings({ format: "png", quality: 1 }, { ...base, hasAlpha: true }), []);

  const upscale = exportWarnings({ format: "webp", quality: 0.9 }, { ...base, outputWidth: 2000, outputHeight: 2000 });
  assert.equal(upscale.length, 1);
  assert.match(upscale[0]!, /larger than the original/);

  // Both warnings can appear together.
  const both = exportWarnings(
    { format: "jpeg", quality: 0.9 },
    { ...base, hasAlpha: true, outputWidth: 2000 },
  );
  assert.equal(both.length, 2);
});

// ---------------------------------------------------------------------------
// Provider neutrality
// ---------------------------------------------------------------------------

test("logic: no user-facing label or message names a provider", () => {
  const blob = [
    ...ASPECT_PRESETS.flatMap((preset) => [preset.id, preset.label]),
    ...FILTER_PRESETS.flatMap((preset) => [preset.id, preset.label]),
    ...ADJUSTMENT_META.map((meta) => meta.label),
    ...EXPORT_FORMATS.flatMap((meta) => [meta.id, meta.label, meta.mimeType]),
  ].join(" ");

  assert.doesNotMatch(blob, /gemini/i);
});
