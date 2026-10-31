"use client";

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { ComponentType, SVGProps } from "react";
import {
  ArrowDownIcon,
  ArrowLeftIcon,
  ArrowUpIcon,
  CloseIcon,
  CropIcon,
  CursorIcon,
  DownloadIcon,
  EyeIcon,
  EyeOffIcon,
  FlipHIcon,
  FlipVIcon,
  GridIcon,
  ImageIcon,
  InfoIcon,
  LockIcon,
  PlusIcon,
  RedoIcon,
  RefreshIcon,
  ResizeIcon,
  RotateCwIcon,
  ShapeIcon,
  SlidersIcon,
  StarIcon,
  TextIcon,
  TrashIcon,
  UndoIcon,
  UnlockIcon,
} from "@/components/icons";
import {
  IMAGE_INPUT_ACCEPT,
  MAX_IMAGE_BYTES,
  formatFileSize,
  isImageMimeType,
  normaliseMimeType,
  validateAttachment,
} from "@/lib/attachments";
import { cn } from "@/lib/utils";
import {
  type CropRect,
  type ExportFormat,
  type History,
  type Layer,
  ADJUSTMENT_META,
  ASPECT_PRESETS,
  EXPORT_FORMATS,
  FILTER_PRESETS,
  MAX_CANVAS_SIZE,
  buildFilterString,
  canRedo,
  canUndo,
  clampCrop,
  clampDimensionsToMax,
  commitHistory,
  constrainCropToAspect,
  createHistory,
  defaultCrop,
  exportFileName,
  exportWarnings,
  getAspectPreset,
  getExportFormat,
  matchPreset,
  redoHistory,
  removeLayer,
  reorderLayer,
  setLayerLocked,
  setLayerOpacity,
  setLayerVisible,
  undoHistory,
  validateExportSettings,
  validateImageDimensions,
} from "@/lib/photoLogic";
import {
  type CollageLayout,
  type EditTransformAction,
  type EditorLayer,
  type LayerPatch,
  type PhotoDocument,
  type ShapeKind,
  COLLAGE_GAP_MAX,
  COLLAGE_LAYOUTS,
  COLLAGE_SIZE,
  DEFAULT_TEXT_SHADOW,
  PHOTO_FONT_STACK,
  SIZE_PRESETS,
  STICKERS,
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
  getSticker,
  hitTestLayers,
  newLayerId,
  resizeDocument,
  resolveResize,
  resetAdjustments,
  rotatedCropSize,
  setAdjustment,
  updateLayer,
} from "@/lib/photoEditor";

/** The tool currently driving the canvas interaction and the side panel. */
type EditorTool =
  | "move"
  | "crop"
  | "adjust"
  | "text"
  | "shape"
  | "stickers"
  | "collage"
  | "resize"
  | "export";

/** A collage in progress: its layout, gap, and one decoded photo per slot. */
type CollageState = {
  layout: CollageLayout;
  gap: number;
  slots: (HTMLCanvasElement | null)[];
};

type Corner = "nw" | "ne" | "sw" | "se";

/** What a pointer drag on the canvas is doing, tracked in a ref. */
type DragState =
  | { kind: "layer"; id: string; offsetX: number; offsetY: number }
  | { kind: "crop-move"; startX: number; startY: number; origin: CropRect }
  | { kind: "crop-new"; anchorX: number; anchorY: number }
  | { kind: "crop-resize"; corner: Corner; startX: number; startY: number; origin: CropRect };

/** A layer's drawn bounds, recorded while rendering so clicks can find it. */
interface CanvasBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

const TOOLS: ReadonlyArray<{
  id: EditorTool;
  label: string;
  Icon: ComponentType<SVGProps<SVGSVGElement>>;
  title: string;
}> = [
  { id: "move", label: "Move", Icon: CursorIcon, title: "Move and edit layers" },
  { id: "crop", label: "Crop", Icon: CropIcon, title: "Crop the photo" },
  { id: "adjust", label: "Adjust", Icon: SlidersIcon, title: "Tune colours and looks" },
  { id: "text", label: "Text", Icon: TextIcon, title: "Add a text layer" },
  { id: "shape", label: "Shapes", Icon: ShapeIcon, title: "Add rectangles, ovals and triangles" },
  { id: "stickers", label: "Stickers", Icon: StarIcon, title: "Add star, heart, bolt and more" },
  { id: "collage", label: "Collage", Icon: GridIcon, title: "Join 2, 3 or 4 photos" },
  { id: "resize", label: "Resize", Icon: ResizeIcon, title: "Canvas size and presets" },
  { id: "export", label: "Export", Icon: DownloadIcon, title: "Download the finished image" },
];

/** Stated on the canvas and the export panel - true of every action here. */
const LOCAL_NOTE =
  "Everything runs on a canvas inside this browser tab. Your photo is never uploaded anywhere.";

/* Quick-start coaching strip: shown until the reader dismisses it, remembered
   in localStorage. Read through useSyncExternalStore so the server can render
   (assuming "not dismissed") without a hydration mismatch, and the strip
   re-renders the moment the dismiss event fires. */
const GUIDE_DISMISSED_KEY = "supreme-photo-guide-dismissed";
const GUIDE_DISMISSED_EVENT = "supreme-photo-guide-dismissed";

function readGuideDismissed(): boolean {
  try {
    return window.localStorage.getItem(GUIDE_DISMISSED_KEY) === "1";
  } catch {
    return false;
  }
}

function subscribeToGuideDismissal(onStoreChange: () => void): () => void {
  window.addEventListener(GUIDE_DISMISSED_EVENT, onStoreChange);
  return () => window.removeEventListener(GUIDE_DISMISSED_EVENT, onStoreChange);
}

/**
 * The working Photo Studio, reached from its card in Creator Studio.
 *
 * This is a REAL editor: uploads are validated by the shared attachment
 * rules, the preview is drawn by the same code path the export uses, every
 * slider maps to a canvas filter the browser applies, and undo/redo walks
 * the document snapshots built by photoEditor.ts. Nothing here is mocked -
 * if a control exists, it changes the pixels.
 *
 * Layout is three zones: a top tool rail, the photo on its workbench, and a
 * context panel on the right that changes with the active tool.
 */
export function PhotoStudio({ onBack }: { onBack: () => void }) {
  const [source, setSource] = useState<HTMLCanvasElement | null>(null);
  const [sourceMime, setSourceMime] = useState("image/png");
  const [originalName, setOriginalName] = useState("");

  const [history, setHistory] = useState<History<PhotoDocument>>(() =>
    createHistory(createDocument(1, 1)),
  );
  const [tool, setTool] = useState<EditorTool>("move");
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const [busy, setBusy] = useState<"loading" | "exporting" | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);

  const [exportFormat, setExportFormat] = useState<ExportFormat>("png");
  const [exportQuality, setExportQuality] = useState(0.92);

  const [cropDraft, setCropDraft] = useState<CropRect | null>(null);
  const [cropAspectId, setCropAspectId] = useState("free");

  const [widthInput, setWidthInput] = useState("");
  const [heightInput, setHeightInput] = useState("");
  const [lockAspect, setLockAspect] = useState(true);

  /**
   * The collage being assembled, when the Collage tool is in use. The slot
   * photos are decoded canvases kept OUTSIDE the document (history snapshots
   * must never carry pixels); the visible source is recomposed from them.
   * `collageRef` mirrors this state synchronously so a rapid second drop reads
   * the committed slots instead of a stale render closure (see addPhotoToSlot).
   */
  const [collage, setCollage] = useState<CollageState | null>(null);
  const collageRef = useRef<CollageState | null>(null);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const collageInputRef = useRef<HTMLInputElement | null>(null);
  const collageSlotRef = useRef<number>(0);
  const dragRef = useRef<DragState | null>(null);
  const boundsRef = useRef<Map<string, CanvasBounds>>(new Map());

  const doc = history.present;
  const hasImage = source !== null;
  const selected = selectedId !== null ? doc.layers.find((l) => l.id === selectedId) ?? null : null;
  const exportMeta = getExportFormat(exportFormat) ?? EXPORT_FORMATS[0]!;
  const activePresetId = matchPreset(doc.adjustments);

  // The quick-start strip hides itself for this browser once dismissed.
  const guideDismissed = useSyncExternalStore(
    subscribeToGuideDismissal,
    readGuideDismissed,
    () => false,
  );

  function dismissGuide() {
    try {
      window.localStorage.setItem(GUIDE_DISMISSED_KEY, "1");
    } catch {
      /* private mode - the strip simply reappears next time */
    }
    window.dispatchEvent(new Event(GUIDE_DISMISSED_EVENT));
  }

  /**
   * The single paint path: whatever the tool needs, drawn from the document
   * by the same functions the export later re-runs at full size.
   */
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !source) return;
    const context = canvas.getContext("2d");
    if (!context) return;

    boundsRef.current.clear();

    if (tool === "crop") {
      canvas.width = source.width;
      canvas.height = source.height;
      drawCropView(context, source, cropDraft);
      return;
    }

    canvas.width = doc.outputWidth;
    canvas.height = doc.outputHeight;
    drawDocument(context, doc, source, boundsRef.current);

    if (selectedId !== null) {
      const bounds = boundsRef.current.get(selectedId);
      if (bounds) drawSelection(context, bounds, canvas.width);
    }
  }, [source, doc, tool, selectedId, cropDraft]);

  /* --- File handling ---------------------------------------------------- */

  /**
   * Validates and decodes a picked file to a canvas, applying the same type,
   * attachment and dimension rules the main photo load uses. Shared by the
   * single-photo open and every collage slot so there is one rule path.
   */
  async function decodeToCanvas(
    file: File,
  ): Promise<
    { ok: true; canvas: HTMLCanvasElement; notice: string | null } | { ok: false; error: string }
  > {
    const typeProblem = isImageMimeType(normaliseMimeType(file.type))
      ? null
      : "Unsupported file type. This editor opens PNG, JPG and WEBP images.";
    const problem =
      typeProblem ??
      validateAttachment({ name: file.name, mimeType: file.type, size: file.size });

    if (problem) return { ok: false, error: problem };

    const objectUrl = URL.createObjectURL(file);

    try {
      const image = new Image();
      await new Promise<void>((resolve, reject) => {
        image.onload = () => resolve();
        image.onerror = () => reject(new Error("decode"));
        image.src = objectUrl;
      });

      let width = image.naturalWidth;
      let height = image.naturalHeight;
      let notice: string | null = null;

      const dimensions = validateImageDimensions({ width, height });
      if (!dimensions.ok) {
        const scaled = clampDimensionsToMax({ width, height });
        if (!scaled.scaled) return { ok: false, error: dimensions.error };
        notice =
          `That image is larger than this editor supports, so it was opened at ` +
          `${scaled.width} x ${scaled.height} pixels instead of ${width} x ${height}.`;
        width = scaled.width;
        height = scaled.height;
      }

      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext("2d");
      if (!context) {
        return { ok: false, error: "Your browser could not create a canvas to edit on." };
      }
      context.drawImage(image, 0, 0, width, height);

      return { ok: true, canvas, notice };
    } catch {
      return {
        ok: false,
        error: "That file could not be decoded as an image. It may be damaged or an unsupported variant.",
      };
    } finally {
      URL.revokeObjectURL(objectUrl);
    }
  }

  async function loadFile(file: File) {
    setBusy("loading");
    setFailure(null);
    setNotice(null);
    setFeedback(null);

    const result = await decodeToCanvas(file);
    setBusy(null);

    if (!result.ok) {
      setFailure(result.error);
      return;
    }

    if (result.notice) setNotice(result.notice);

    setSource(result.canvas);
    setSourceMime(normaliseMimeType(file.type));
    setOriginalName(file.name);
    setHistory(createHistory(createDocument(result.canvas.width, result.canvas.height)));
    setWidthInput(String(result.canvas.width));
    setHeightInput(String(result.canvas.height));
    setSelectedId(null);
    setCropDraft(null);
    setCollage(null);
    collageRef.current = null;
    setTool("move");
  }

  /* --- Collage ----------------------------------------------------------- */

  /**
   * Paints a collage state onto a fresh COLLAGE_SIZE canvas: a solid backing
   * fills the gaps, then each slot's photo is cover-fitted into its rect.
   * Empty slots simply show the backing colour - visible and honest.
   */
  function composeCollage(state: CollageState): HTMLCanvasElement {
    const canvas = document.createElement("canvas");
    canvas.width = COLLAGE_SIZE;
    canvas.height = COLLAGE_SIZE;
    const context = canvas.getContext("2d");

    if (context) {
      context.fillStyle = "#0d0d16";
      context.fillRect(0, 0, COLLAGE_SIZE, COLLAGE_SIZE);

      const rects = collageSlotRects(state.layout, COLLAGE_SIZE, COLLAGE_SIZE, state.gap);
      rects.forEach((rect, index) => {
        const photo = state.slots[index] ?? null;
        if (!photo) return;
        const crop = coverRect(photo, rect);
        context.drawImage(
          photo,
          crop.x,
          crop.y,
          crop.width,
          crop.height,
          rect.x,
          rect.y,
          rect.width,
          rect.height,
        );
      });
    }

    return canvas;
  }

  /**
   * Commits a collage state: recomposes the visible source and, when the
   * canvas size just changed (a fresh or re-laid-out collage), resets the
   * document to that square so crop/resize maths stays consistent.
   */
  function applyCollageState(next: CollageState, options: { reset: boolean }) {
    const composed = composeCollage(next);
    setCollage(next);
    collageRef.current = next;
    setSource(composed);

    if (options.reset) {
      setHistory(createHistory(createDocument(COLLAGE_SIZE, COLLAGE_SIZE)));
      setWidthInput(String(COLLAGE_SIZE));
      setHeightInput(String(COLLAGE_SIZE));
      setSelectedId(null);
    }
  }

  /** Starts a collage: the current photo (if any) lands in the first slot. */
  function startCollage(layout: CollageLayout) {
    const count = collageSlotCount(layout);
    const slots: (HTMLCanvasElement | null)[] = Array.from({ length: count }, () => null);
    if (source) slots[0] = source;

    applyCollageState({ layout, gap: 12, slots }, { reset: true });
    setNotice(
      source
        ? "Collage started - your current photo is in the first slot. Fill the rest below."
        : "Collage started. Fill each slot with a photo below.",
    );
  }

  function changeCollageLayout(layout: CollageLayout) {
    const current = collageRef.current;
    if (!current) {
      startCollage(layout);
      return;
    }

    const count = collageSlotCount(layout);
    const slots = Array.from({ length: count }, (_, index) => current.slots[index] ?? null);
    // Same canvas size, so the document (and any layers) carry over untouched.
    applyCollageState({ ...current, layout, slots }, { reset: false });
    setTool("collage");
  }

  function changeCollageGap(gap: number) {
    const current = collageRef.current;
    if (!current) return;
    applyCollageState({ ...current, gap }, { reset: false });
    setTool("collage");
  }

  /** Opens the file picker aimed at one collage slot. */
  function pickCollageSlot(index: number) {
    collageSlotRef.current = index;
    collageInputRef.current?.click();
  }

  /** Decodes a photo and drops it into one collage slot. */
  async function addPhotoToSlot(index: number, file: File) {
    setBusy("loading");
    setFailure(null);

    const result = await decodeToCanvas(file);
    setBusy(null);

    if (!result.ok) {
      setFailure(result.error);
      return;
    }
    if (result.notice) setNotice(result.notice);

    // Read through the ref, not the render closure: two drops fired in quick
    // succession both captured the same old `collage`, and the slower one would
    // otherwise clobber the faster one's slot. The ref always holds the last
    // committed state, so each apply lands on top of the other.
    const base = collageRef.current ?? {
      layout: "2" as CollageLayout,
      gap: 12,
      slots: [null, null],
    };
    const slots = [...base.slots];
    while (slots.length <= index) slots.push(null);
    slots[index] = result.canvas;

    applyCollageState({ ...base, slots }, { reset: collageRef.current === null });
    setTool("collage");
  }

  /* --- History ---------------------------------------------------------- */

  /**
   * The resize form mirrors the output size. It re-syncs from the event
   * handlers that can move that size (commit, undo, redo, open) instead of
   * from an effect, so whatever is typed stays until a real size change.
   */
  function syncResizeInputs(from: PhotoDocument, to: PhotoDocument) {
    if (from.outputWidth === to.outputWidth && from.outputHeight === to.outputHeight) return;
    setWidthInput(String(to.outputWidth));
    setHeightInput(String(to.outputHeight));
  }

  function applyDoc(next: PhotoDocument, coalesceKey?: string) {
    setHistory((current) => commitHistory(current, next, coalesceKey));
    syncResizeInputs(doc, next);
  }

  function undo() {
    const next = undoHistory(history);
    setHistory(next);
    syncResizeInputs(doc, next.present);
  }

  function redo() {
    const next = redoHistory(history);
    setHistory(next);
    syncResizeInputs(doc, next.present);
  }

  function handleKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    const target = event.target as HTMLElement | null;
    const tag = target?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target?.isContentEditable) {
      return;
    }

    if (event.key === "Escape" && tool === "crop") {
      event.stopPropagation();
      setCropDraft(null);
      setTool("move");
      return;
    }

    const key = event.key.toLowerCase();
    if ((event.ctrlKey || event.metaKey) && (key === "z" || key === "y")) {
      event.preventDefault();
      if (key === "y" || event.shiftKey) redo();
      else undo();
    }
  }

  /* --- Tools ------------------------------------------------------------ */

  function handleToolChange(next: EditorTool) {
    if (next === "crop" && tool !== "crop") {
      setCropDraft({ ...doc.crop });
      setCropAspectId("free");
      setSelectedId(null);
      setTool("crop");
      return;
    }
    if (tool === "crop" && next !== "crop") setCropDraft(null);
    setTool(next);
  }

  function applyCurrentCrop() {
    if (!cropDraft) return;
    applyDoc(applyCrop(doc, cropDraft));
    setCropDraft(null);
    setTool("move");
  }

  function cancelCrop() {
    setCropDraft(null);
    setTool("move");
  }

  function chooseAspect(id: string) {
    setCropAspectId(id);
    if (cropDraft && source) {
      setCropDraft(
        constrainCropToAspect(
          cropDraft,
          getAspectPreset(id).ratio,
          { width: source.width, height: source.height },
        ),
      );
    }
  }

  function rotateOrFlip(action: EditTransformAction) {
    applyDoc(applyTransform(doc, action));
  }

  /* --- Layers ----------------------------------------------------------- */

  function handleAddText() {
    const id = newLayerId(doc);
    applyDoc(addTextLayer(doc));
    setSelectedId(id);
    setTool("move");
  }

  function handleAddShape(kind: ShapeKind) {
    const id = newLayerId(doc);
    applyDoc(addShapeLayer(doc, kind));
    setSelectedId(id);
    setTool("move");
  }

  /** Adds a sticker - same shape-layer machinery, different catalogue id. */
  function handleAddSticker(id: string) {
    const sticker = getSticker(id);
    if (!sticker) return;
    handleAddShape(sticker.id as ShapeKind);
  }

  /** Puts every edit back to the freshly opened photo. */
  function resetAll() {
    if (!source) return;
    const fresh = createDocument(doc.sourceWidth, doc.sourceHeight);
    applyDoc(fresh);
    setSelectedId(null);
    setCropDraft(null);
    setNotice("All edits were reset - the photo is back to its original state.");
  }

  function patchSelected(patch: LayerPatch, coalesceKey?: string) {
    if (selectedId === null) return;
    applyDoc(updateLayer(doc, selectedId, patch), coalesceKey);
  }

  function deleteSelected() {
    if (selectedId === null) return;
    applyDoc({ ...doc, layers: toEditorLayers(removeLayer(doc.layers, selectedId)) });
    setSelectedId(null);
  }

  function changeStack(id: string, direction: "up" | "down") {
    applyDoc({ ...doc, layers: toEditorLayers(reorderLayer(doc.layers, id, direction)) });
  }

  /* --- Export ----------------------------------------------------------- */

  const exportWarningsList = useMemo(() => {
    const warnings = exportWarnings(
      { format: exportFormat, quality: exportQuality },
      {
        hasAlpha: sourceMime !== "image/jpeg" || doc.layers.length > 0,
        sourceWidth: doc.sourceWidth,
        sourceHeight: doc.sourceHeight,
        outputWidth: doc.outputWidth,
        outputHeight: doc.outputHeight,
      },
    );

    // An unfilled collage slot exports as the backing colour - say so first.
    if (collage) {
      const empty = collage.slots.filter((slot) => slot === null).length;
      if (empty > 0) {
        warnings.unshift(
          `${empty} collage ${empty === 1 ? "slot is" : "slots are"} still empty - ` +
            `they export as a dark panel.`,
        );
      }
    }

    return warnings;
  }, [exportFormat, exportQuality, sourceMime, doc, collage]);

  async function handleExport() {
    if (!source) return;

    const validation = validateExportSettings({ format: exportFormat, quality: exportQuality });
    if (!validation.ok) {
      setFailure(validation.error);
      return;
    }

    setBusy("exporting");
    setFailure(null);
    setFeedback(null);

    try {
      const output = document.createElement("canvas");
      output.width = doc.outputWidth;
      output.height = doc.outputHeight;
      const context = output.getContext("2d");
      if (!context) throw new Error("no 2d context");

      // JPEG cannot store transparency; fill white exactly as the warning says.
      if (validation.settings.format === "jpeg") {
        context.fillStyle = "#ffffff";
        context.fillRect(0, 0, output.width, output.height);
      }

      drawDocument(context, doc, source);

      const mimeType = getExportFormat(validation.settings.format)?.mimeType ?? "image/png";
      const blob = await new Promise<Blob | null>((resolve) =>
        output.toBlob(resolve, mimeType, validation.settings.quality),
      );
      if (!blob) throw new Error("encode failed");

      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = exportFileName(originalName, validation.settings.format);
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1_000);

      setFeedback(`Downloaded as ${anchor.download}.`);
    } catch {
      setFeedback("Export failed - the browser could not encode this image.");
    } finally {
      setBusy(null);
    }
  }

  /* --- Canvas pointer interaction --------------------------------------- */

  function pointerToCanvas(event: React.PointerEvent<HTMLCanvasElement>) {
    const canvas = canvasRef.current;
    if (!canvas) return { x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    return {
      x: Math.round(
        (event.clientX - rect.left) * (canvas.width / Math.max(1, rect.width)),
      ),
      y: Math.round(
        (event.clientY - rect.top) * (canvas.height / Math.max(1, rect.height)),
      ),
    };
  }

  function cropCornerAt(point: { x: number; y: number }, rect: CropRect) {
    const reach = Math.max(
      8,
      Math.round(Math.min(source?.width ?? 0, source?.height ?? 0) * 0.04),
    );
    const near = (ax: number, ay: number) =>
      Math.abs(point.x - ax) <= reach && Math.abs(point.y - ay) <= reach;

    if (near(rect.x, rect.y)) return "nw" as const;
    if (near(rect.x + rect.width, rect.y)) return "ne" as const;
    if (near(rect.x, rect.y + rect.height)) return "sw" as const;
    if (near(rect.x + rect.width, rect.y + rect.height)) return "se" as const;
    return null;
  }

  function handlePointerDown(event: React.PointerEvent<HTMLCanvasElement>) {
    if (!source) return;
    const point = pointerToCanvas(event);

    if (tool === "crop") {
      const draft = cropDraft ?? defaultCrop({ width: source.width, height: source.height });
      const corner = cropCornerAt(point, draft);
      const inside =
        point.x >= draft.x &&
        point.x < draft.x + draft.width &&
        point.y >= draft.y &&
        point.y < draft.y + draft.height;

      if (corner) {
        dragRef.current = {
          kind: "crop-resize",
          corner,
          startX: point.x,
          startY: point.y,
          origin: { ...draft },
        };
      } else if (inside) {
        dragRef.current = {
          kind: "crop-move",
          startX: point.x,
          startY: point.y,
          origin: { ...draft },
        };
      } else {
        dragRef.current = { kind: "crop-new", anchorX: point.x, anchorY: point.y };
      }
      event.currentTarget.setPointerCapture(event.pointerId);
      return;
    }

    if (tool !== "move") return;

    const hitId = hitTestLayers(doc, point);
    setSelectedId(hitId);
    if (hitId === null) return;

    const layer = doc.layers.find((entry) => entry.id === hitId);
    if (!layer) return;

    dragRef.current = {
      kind: "layer",
      id: hitId,
      offsetX: point.x - layer.x,
      offsetY: point.y - layer.y,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function handlePointerMove(event: React.PointerEvent<HTMLCanvasElement>) {
    const drag = dragRef.current;
    if (!drag || !source) return;
    const point = pointerToCanvas(event);
    const size = { width: source.width, height: source.height };
    const withAspect = (rect: CropRect) =>
      constrainCropToAspect(rect, getAspectPreset(cropAspectId).ratio, size);

    if (drag.kind === "layer") {
      applyDoc(
        updateLayer(doc, drag.id, {
          x: point.x - drag.offsetX,
          y: point.y - drag.offsetY,
        }),
        `layer-move:${drag.id}`,
      );
      return;
    }

    if (drag.kind === "crop-new") {
      setCropDraft(
        withAspect(
          clampCrop(
            {
              x: Math.min(drag.anchorX, point.x),
              y: Math.min(drag.anchorY, point.y),
              width: Math.abs(point.x - drag.anchorX),
              height: Math.abs(point.y - drag.anchorY),
            },
            size,
          ),
        ),
      );
      return;
    }

    if (drag.kind === "crop-move") {
      setCropDraft(
        withAspect(
          clampCrop(
            {
              ...drag.origin,
              x: drag.origin.x + (point.x - drag.startX),
              y: drag.origin.y + (point.y - drag.startY),
            },
            size,
          ),
        ),
      );
      return;
    }

    // crop-resize: the dragged corner follows the pointer, the others stay.
    let x1 = drag.origin.x;
    let y1 = drag.origin.y;
    let x2 = drag.origin.x + drag.origin.width;
    let y2 = drag.origin.y + drag.origin.height;

    if (drag.corner === "nw" || drag.corner === "ne") y1 = point.y;
    else y2 = point.y;
    if (drag.corner === "nw" || drag.corner === "sw") x1 = point.x;
    else x2 = point.x;

    setCropDraft(
      withAspect(
        clampCrop(
          {
            x: Math.min(x1, x2),
            y: Math.min(y1, y2),
            width: Math.abs(x2 - x1),
            height: Math.abs(y2 - y1),
          },
          size,
        ),
      ),
    );
  }

  function handlePointerEnd(event: React.PointerEvent<HTMLCanvasElement>) {
    dragRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  }

  /* --- Panel ------------------------------------------------------------ */

  const panel = !hasImage ? (
    <div className="px-4 py-6">
      <div className="flex gap-3 rounded-xl border border-line bg-elevated/60 px-4 py-3">
        <InfoIcon width={16} height={16} className="mt-0.5 shrink-0 text-muted" />
        <p className="text-[12.5px] leading-relaxed text-muted">
          {busy === "loading"
            ? "Decoding your photo..."
            : "Open a photo first. Its tools and layers will appear here."}
        </p>
      </div>
      <p className="mt-4 text-[12px] leading-relaxed text-muted/90">{LOCAL_NOTE}</p>
    </div>
  ) : tool === "crop" ? (
    <>
      <Section title="Aspect ratio">
        <div className="grid grid-cols-4 gap-1.5">
          {ASPECT_PRESETS.map((preset) => (
            <Chip
              key={preset.id}
              active={cropAspectId === preset.id}
              onClick={() => chooseAspect(preset.id)}
            >
              {preset.id === "free" ? "Free" : preset.id}
            </Chip>
          ))}
        </div>
      </Section>

      <Section title="Crop frame">
        {cropDraft && (
          <p className="text-[12px] text-muted">
            {cropDraft.width} x {cropDraft.height} px at ({cropDraft.x}, {cropDraft.y})
          </p>
        )}
        <button
          type="button"
          onClick={() =>
            source && setCropDraft(defaultCrop({ width: source.width, height: source.height }))
          }
          className="w-full rounded-lg border border-line bg-elevated px-3 py-2 text-[12px] font-medium text-ink transition-colors hover:border-line-strong"
        >
          Reset to the whole photo
        </button>
      </Section>

      <Section title="Apply">
        <div className="grid grid-cols-2 gap-2">
          <button
            type="button"
            onClick={applyCurrentCrop}
            disabled={!cropDraft}
            className="flex items-center justify-center gap-1.5 rounded-lg bg-accent px-3 py-2 text-[12px] font-medium text-white shadow-md shadow-accent/25 transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
          >
            Apply crop
          </button>
          <button
            type="button"
            onClick={cancelCrop}
            className="rounded-lg border border-line bg-elevated px-3 py-2 text-[12px] font-medium text-ink transition-colors hover:border-line-strong"
          >
            Cancel
          </button>
        </div>
        <p className="text-[11.5px] leading-relaxed text-muted">
          Drag the frame on the photo to reposition it; drag a corner to resize. Nothing changes
          until you apply, and Undo can bring the old crop back.
        </p>
      </Section>
    </>
  ) : tool === "adjust" ? (
    <>
      <Section title="Looks">
        <div className="grid grid-cols-3 gap-1.5">
          {FILTER_PRESETS.map((preset) => (
            <Chip
              key={preset.id}
              active={activePresetId === preset.id}
              onClick={() => applyDoc(applyFilterPreset(doc, preset.id))}
            >
              {preset.label}
            </Chip>
          ))}
        </div>
      </Section>

      <Section
        title="Adjustments"
        action={
          <button
            type="button"
            onClick={() => applyDoc(resetAdjustments(doc))}
            className="text-[11px] font-medium text-muted underline-offset-2 hover:text-ink hover:underline"
          >
            Reset
          </button>
        }
      >
        {ADJUSTMENT_META.map((meta) => {
          const value = doc.adjustments[meta.id];
          return (
            <label key={meta.id} className="block">
              <span className="flex items-baseline justify-between text-[12px] text-ink">
                {meta.label}
                <span className="text-[11px] text-muted">
                  {value}
                  {meta.unit}
                </span>
              </span>
              <input
                type="range"
                min={meta.min}
                max={meta.max}
                step={meta.decimals === 1 ? 0.1 : 1}
                value={value}
                onChange={(event) =>
                  applyDoc(
                    setAdjustment(doc, meta.id, Number(event.target.value)),
                    `adjust:${meta.id}`,
                  )
                }
                aria-label={meta.label}
                className="photo-range mt-1 w-full"
              />
            </label>
          );
        })}
        <p className="text-[11.5px] leading-relaxed text-muted">
          Adjustments paint the photo only - text and shape colours stay exactly as you set them.
        </p>
      </Section>
    </>
  ) : tool === "text" ? (
    <Section title="Text layer">
      <button
        type="button"
        onClick={handleAddText}
        className="flex w-full items-center justify-center gap-2 rounded-xl bg-accent px-4 py-2.5 text-sm font-medium text-white shadow-md shadow-accent/25 transition-opacity hover:opacity-90"
      >
        <PlusIcon width={15} height={15} />
        Add text layer
      </button>
      <p className="text-[12px] leading-relaxed text-muted">
        A new layer lands in the centre of the photo. Drag it into place on the canvas, then edit
        the wording, size, colour and alignment in the Move tool&apos;s selection panel.
      </p>
    </Section>
  ) : tool === "shape" ? (
    <Section title="Shape layers">
      <div className="grid grid-cols-3 gap-2">
        {(["rectangle", "ellipse", "triangle"] as const).map((kind) => (
          <button
            key={kind}
            type="button"
            onClick={() => handleAddShape(kind)}
            className="flex flex-col items-center gap-1.5 rounded-xl border border-line bg-elevated px-2 py-3 text-[11px] font-medium text-ink transition-colors hover:border-accent/50 hover:bg-elevated active:scale-95"
          >
            <ShapeIcon width={18} height={18} className="text-accent" />
            {kind === "rectangle" ? "Rect" : kind === "ellipse" ? "Oval" : "Triangle"}
          </button>
        ))}
      </div>
      <p className="text-[12px] leading-relaxed text-muted">
        Shapes stack like text layers: drag them on the canvas and style them from the Move
        tool&apos;s
        selection panel.
      </p>
    </Section>
  ) : tool === "stickers" ? (
    <Section title="Stickers">
      <div className="grid grid-cols-4 gap-2">
        {STICKERS.map((sticker) => (
          <button
            key={sticker.id}
            type="button"
            title={`Add ${sticker.name.toLowerCase()}`}
            onClick={() => handleAddSticker(sticker.id)}
            className="flex flex-col items-center gap-1 rounded-xl border border-line bg-elevated px-1 py-2.5 text-[10px] font-medium text-ink transition-colors hover:border-accent/50 hover:bg-elevated active:scale-95"
          >
            <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" className="text-accent">
              <path d={sticker.path} fill="currentColor" />
            </svg>
            {sticker.name}
          </button>
        ))}
      </div>
      <p className="text-[12px] leading-relaxed text-muted">
        Stickers land in the centre of the canvas. Drag them into place, then recolour or resize
        them from the Move tool&apos;s selection panel - just like any other layer.
      </p>
    </Section>
  ) : tool === "collage" ? (
    <>
      <Section title="Layout">
        <div className="grid grid-cols-3 gap-1.5">
          {COLLAGE_LAYOUTS.map((layout) => (
            <Chip
              key={layout.id}
              active={collage?.layout === layout.id}
              onClick={() => changeCollageLayout(layout.id)}
            >
              {layout.label}
            </Chip>
          ))}
        </div>
        {!collage && (
          <p className="text-[12px] leading-relaxed text-muted">
            Pick a layout to start. Your current photo fills the first slot; add more photos to
            the empty slots below.
          </p>
        )}
      </Section>

      {collage && (
        <>
          <Section title={`Spacing - ${collage.gap}px`}>
            <input
              type="range"
              min={0}
              max={COLLAGE_GAP_MAX}
              step={2}
              value={collage.gap}
              onChange={(event) => changeCollageGap(Number(event.target.value))}
              aria-label="Gap between photos"
              className="photo-range w-full"
            />
            <p className="text-[11.5px] leading-relaxed text-muted">
              Space between the photos. Layers you add stay on top of the whole collage.
            </p>
          </Section>

          <Section title="Photos">
            <ul className="space-y-1.5 p-0">
              {collage.slots.map((slot, index) => (
                <li
                  key={index}
                  onDragOver={(event) => {
                    event.preventDefault();
                    event.dataTransfer.dropEffect = "copy";
                  }}
                  onDrop={(event) => {
                    event.preventDefault();
                    const file = event.dataTransfer.files?.[0];
                    if (file) void addPhotoToSlot(index, file);
                  }}
                  className="flex items-center gap-2 rounded-lg border border-line bg-elevated/50 px-2 py-1.5 transition-colors hover:border-accent/40"
                >
                  <ImageIcon width={14} height={14} className="shrink-0 text-muted" />
                  <span className="flex-1 text-[12px] text-ink">
                    Photo {index + 1}
                    {slot === null && <span className="text-muted"> - empty</span>}
                  </span>
                  <button
                    type="button"
                    onClick={() => pickCollageSlot(index)}
                    title={`Choose a photo for slot ${index + 1} (or drop one on this row)`}
                    className="rounded-lg border border-line bg-elevated px-2.5 py-1 text-[11.5px] font-medium text-ink transition-colors hover:border-accent/50"
                  >
                    {slot === null ? "Add photo" : "Replace"}
                  </button>
                </li>
              ))}
            </ul>
            <p className="text-[11.5px] leading-relaxed text-muted">
              Drop an image on a row to fill it, or click Add photo. Each photo covers its slot and
              is cropped to fit, so nothing stretches. Empty slots export as a dark panel.
            </p>
          </Section>
        </>
      )}
    </>
  ) : tool === "resize" ? (
    <>
      <Section title="Size presets">
        <div className="grid grid-cols-2 gap-1.5">
          {SIZE_PRESETS.map((preset) => (
            <button
              key={preset.id}
              type="button"
              title={`${preset.width} x ${preset.height} px - applies in one click`}
              onClick={() => applyDoc(applySizePreset(doc, preset.id))}
              className="flex flex-col items-start rounded-xl border border-line bg-elevated px-2.5 py-2 text-left transition-colors hover:border-accent/50 active:scale-95"
            >
              <span className="text-[12px] font-medium text-ink">{preset.label}</span>
              <span className="text-[10.5px] text-muted">
                {preset.width} x {preset.height}
              </span>
            </button>
          ))}
        </div>
        <p className="text-[11.5px] leading-relaxed text-muted">
          One click sets the canvas to that size and scales your layers to match. The photo keeps
          its proportions and fills the new canvas.
        </p>
      </Section>

      <Section title="Exact size">
        <div className="grid grid-cols-2 gap-2">
          <label className="block">
            <span className="block text-[11px] text-muted">Width (px)</span>
            <input
              type="number"
              min={1}
              value={widthInput}
              onChange={(event) => setWidthInput(event.target.value)}
              aria-label="Output width in pixels"
              className="mt-1 w-full rounded-lg border border-line bg-elevated/50 px-2.5 py-1.5 text-sm text-ink outline-none transition-colors focus:border-accent/50"
            />
          </label>
          <label className="block">
            <span className="block text-[11px] text-muted">Height (px)</span>
            <input
              type="number"
              min={1}
              value={heightInput}
              onChange={(event) => setHeightInput(event.target.value)}
              aria-label="Output height in pixels"
              className="mt-1 w-full rounded-lg border border-line bg-elevated/50 px-2.5 py-1.5 text-sm text-ink outline-none transition-colors focus:border-accent/50"
            />
          </label>
        </div>

        <label className="flex items-center gap-2 text-[12px] text-ink">
          <input
            type="checkbox"
            checked={lockAspect}
            onChange={(event) => setLockAspect(event.target.checked)}
            className="accent-[var(--color-accent)]"
          />
          Keep the current aspect ratio
        </label>

        <div className="grid grid-cols-2 gap-2">
          <button
            type="button"
            onClick={() => {
              const size = resolveResize(doc, {
                width: Number(widthInput),
                height: Number(heightInput),
                lockAspect,
              });
              applyDoc(resizeDocument(doc, size.width, size.height));
            }}
            className="rounded-lg bg-accent px-3 py-2 text-[12px] font-medium text-white shadow-md shadow-accent/25 transition-opacity hover:opacity-90"
          >
            Apply size
          </button>
          <button
            type="button"
            onClick={() => {
              const natural = rotatedCropSize(doc);
              applyDoc(resizeDocument(doc, natural.width, natural.height));
            }}
            className="rounded-lg border border-line bg-elevated px-3 py-2 text-[12px] font-medium text-ink transition-colors hover:border-line-strong"
          >
            Back to crop size
          </button>
        </div>

        <p className="text-[11.5px] leading-relaxed text-muted">
          Layers scale with the canvas so the layout stays intact. Maximum {MAX_CANVAS_SIZE} px on
          a side - the browser&apos;s canvas limit.
        </p>
      </Section>
    </>
  ) : tool === "export" ? (
    <>
      <Section title="Format">
        <div className="grid grid-cols-3 gap-1.5">
          {EXPORT_FORMATS.map((meta) => (
            <Chip
              key={meta.id}
              active={exportFormat === meta.id}
              onClick={() => {
                setExportFormat(meta.id);
                setFeedback(null);
              }}
            >
              {meta.label}
            </Chip>
          ))}
        </div>
        <p className="text-[11.5px] leading-relaxed text-muted">
          {exportMeta.supportsTransparency
            ? "This format keeps transparent pixels."
            : "This format has no transparency - alpha becomes white."}
        </p>
      </Section>

      <Section title={`Quality - ${Math.round(exportQuality * 100)}%`}>
        <input
          type="range"
          min={0.1}
          max={1}
          step={0.01}
          value={exportQuality}
          disabled={!exportMeta.usesQuality}
          onChange={(event) => {
            setExportQuality(Number(event.target.value));
            setFeedback(null);
          }}
          aria-label="Export quality"
          className="photo-range w-full disabled:opacity-40"
        />
        <p className="text-[11.5px] leading-relaxed text-muted">
          {exportMeta.usesQuality
            ? "Lower quality makes a smaller file; 100% keeps the most detail."
            : "PNG is lossless - the quality slider applies to JPEG and WebP."}
        </p>
      </Section>

      <Section title="Export">
        <p className="text-[12px] text-muted">
          {doc.outputWidth} x {doc.outputHeight} px, drawn fresh at full size.
        </p>

        {exportWarningsList.length > 0 && (
          <ul className="space-y-1.5 p-0">
            {exportWarningsList.map((warning) => (
              <li
                key={warning}
                className="flex gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-2 text-[11.5px] leading-relaxed text-amber-200"
              >
                <InfoIcon width={13} height={13} className="mt-0.5 shrink-0" />
                <span>{warning}</span>
              </li>
            ))}
          </ul>
        )}

        <button
          type="button"
          onClick={() => void handleExport()}
          disabled={busy !== null}
          className="flex w-full items-center justify-center gap-2 rounded-xl bg-accent px-4 py-2.5 text-sm font-medium text-white shadow-md shadow-accent/25 transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
        >
          <DownloadIcon width={16} height={16} />
          {busy === "exporting" ? "Exporting..." : `Export ${exportMeta.label}`}
        </button>

        {feedback !== null && (
          <p role="status" aria-live="polite" className="text-[12px] text-accent">
            {feedback}
          </p>
        )}
        <p className="text-[11.5px] leading-relaxed text-muted">{LOCAL_NOTE}</p>
      </Section>
    </>
  ) : (
    /* --- move tool: transform, layers, selection ----------------------- */
    <>
      <Section title="Transform">
        <div className="grid grid-cols-3 gap-2">
          <ToolButton label="Rotate" Icon={RotateCwIcon} onClick={() => rotateOrFlip("rotate-cw")} />
          <ToolButton label="Flip H" Icon={FlipHIcon} onClick={() => rotateOrFlip("flip-horizontal")} />
          <ToolButton label="Flip V" Icon={FlipVIcon} onClick={() => rotateOrFlip("flip-vertical")} />
        </div>
        <p className="text-[11.5px] text-muted">
          Output {doc.outputWidth} x {doc.outputHeight} px
        </p>
      </Section>

      <Section title="Layers">
        {doc.layers.length === 0 ? (
          <p className="text-[12px] leading-relaxed text-muted">
            No layers yet. Add text or a shape from the toolbar - the photo itself is always the
            bottom of the stack.
          </p>
        ) : (
          <ul className="space-y-1.5 p-0">
            {[...doc.layers].reverse().map((layer) => {
              const index = doc.layers.findIndex((entry) => entry.id === layer.id);
              return (
                <li
                  key={layer.id}
                  className={cn(
                    "flex items-center gap-1 rounded-lg border px-2 py-1.5",
                    selectedId === layer.id
                      ? "border-accent/60 bg-accent/10"
                      : "border-line bg-elevated/50",
                  )}
                >
                  <button
                    type="button"
                    onClick={() => setSelectedId(layer.id)}
                    aria-label={`Select layer ${layer.name}`}
                    className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                  >
                    {layer.kind === "text" ? (
                      <TextIcon width={13} height={13} className="shrink-0 text-muted" />
                    ) : (
                      <ShapeIcon width={13} height={13} className="shrink-0 text-muted" />
                    )}
                    <span className={cn("truncate text-[12px]", layer.visible ? "text-ink" : "text-muted line-through")}>
                      {layer.name}
                    </span>
                  </button>

                  <RowButton
                    label={layer.visible ? `Hide ${layer.name}` : `Show ${layer.name}`}
                    onClick={() =>
                      applyDoc({
                        ...doc,
                        layers: toEditorLayers(setLayerVisible(doc.layers, layer.id, !layer.visible)),
                      })
                    }
                  >
                    {layer.visible ? <EyeIcon width={13} height={13} /> : <EyeOffIcon width={13} height={13} />}
                  </RowButton>

                  <RowButton
                    label={layer.locked ? `Unlock ${layer.name}` : `Lock ${layer.name}`}
                    onClick={() =>
                      applyDoc({
                        ...doc,
                        layers: toEditorLayers(setLayerLocked(doc.layers, layer.id, !layer.locked)),
                      })
                    }
                  >
                    {layer.locked ? <LockIcon width={13} height={13} /> : <UnlockIcon width={13} height={13} />}
                  </RowButton>

                  <RowButton
                    label={`Move ${layer.name} up`}
                    disabled={index === doc.layers.length - 1}
                    onClick={() => changeStack(layer.id, "up")}
                  >
                    <ArrowUpIcon width={13} height={13} />
                  </RowButton>

                  <RowButton
                    label={`Move ${layer.name} down`}
                    disabled={index === 0}
                    onClick={() => changeStack(layer.id, "down")}
                  >
                    <ArrowDownIcon width={13} height={13} />
                  </RowButton>

                  <RowButton
                    label={`Delete ${layer.name}`}
                    danger
                    onClick={() => {
                      applyDoc({
                        ...doc,
                        layers: toEditorLayers(removeLayer(doc.layers, layer.id)),
                      });
                      if (selectedId === layer.id) setSelectedId(null);
                    }}
                  >
                    <TrashIcon width={13} height={13} />
                  </RowButton>
                </li>
              );
            })}
          </ul>
        )}
      </Section>

      {selected === null ? (
        <Section title="Selection">
          <p className="text-[12px] leading-relaxed text-muted">
            Pick a layer on the canvas or in the list to edit it here.
          </p>
        </Section>
      ) : (
        <Section title={`Selected - ${selected.name}`}>
          <div className="flex gap-1.5">
            <button
              type="button"
              onClick={deleteSelected}
              className="flex items-center gap-1.5 rounded-lg border border-red-500/40 bg-red-500/10 px-2.5 py-1.5 text-[12px] font-medium text-red-300 transition-colors hover:bg-red-500/20"
            >
              <TrashIcon width={13} height={13} />
              Delete
            </button>
            <span
              className={cn(
                "flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-[12px]",
                selected.locked
                  ? "border-amber-500/40 bg-amber-500/10 text-amber-200"
                  : "border-line bg-elevated text-muted",
              )}
            >
              {selected.locked ? <LockIcon width={12} height={12} /> : <UnlockIcon width={12} height={12} />}
              {selected.locked ? "Locked - unlock to move" : "Unlocked"}
            </span>
          </div>

          <label className="block">
            <span className="flex items-baseline justify-between text-[12px] text-ink">
              Opacity
              <span className="text-[11px] text-muted">{Math.round(selected.opacity * 100)}%</span>
            </span>
            <input
              type="range"
              min={0}
              max={1}
              step={0.01}
              value={selected.opacity}
              disabled={selected.locked}
              onChange={(event) =>
                applyDoc({
                  ...doc,
                  layers: toEditorLayers(
                    setLayerOpacity(doc.layers, selected.id, Number(event.target.value)),
                  ),
                })
              }
              aria-label="Layer opacity"
              className="photo-range mt-1 w-full disabled:opacity-40"
            />
          </label>

          <div className="grid grid-cols-2 gap-2">
            <label className="block">
              <span className="block text-[11px] text-muted">X</span>
              <input
                type="number"
                value={selected.x}
                disabled={selected.locked}
                onChange={(event) => {
                  if (event.target.value !== "") patchSelected({ x: Number(event.target.value) });
                }}
                aria-label="Layer X position"
                className="mt-1 w-full rounded-lg border border-line bg-elevated/50 px-2.5 py-1.5 text-sm text-ink outline-none transition-colors focus:border-accent/50 disabled:opacity-40"
              />
            </label>
            <label className="block">
              <span className="block text-[11px] text-muted">Y</span>
              <input
                type="number"
                value={selected.y}
                disabled={selected.locked}
                onChange={(event) => {
                  if (event.target.value !== "") patchSelected({ y: Number(event.target.value) });
                }}
                aria-label="Layer Y position"
                className="mt-1 w-full rounded-lg border border-line bg-elevated/50 px-2.5 py-1.5 text-sm text-ink outline-none transition-colors focus:border-accent/50 disabled:opacity-40"
              />
            </label>
            <label className="block">
              <span className="block text-[11px] text-muted">Width</span>
              <input
                type="number"
                min={1}
                value={selected.width}
                disabled={selected.locked}
                onChange={(event) => {
                  if (event.target.value !== "") patchSelected({ width: Number(event.target.value) });
                }}
                aria-label="Layer width"
                className="mt-1 w-full rounded-lg border border-line bg-elevated/50 px-2.5 py-1.5 text-sm text-ink outline-none transition-colors focus:border-accent/50 disabled:opacity-40"
              />
            </label>
            <label className="block">
              <span className="block text-[11px] text-muted">Height</span>
              <input
                type="number"
                min={1}
                value={selected.height}
                disabled={selected.locked}
                onChange={(event) => {
                  if (event.target.value !== "") patchSelected({ height: Number(event.target.value) });
                }}
                aria-label="Layer height"
                className="mt-1 w-full rounded-lg border border-line bg-elevated/50 px-2.5 py-1.5 text-sm text-ink outline-none transition-colors focus:border-accent/50 disabled:opacity-40"
              />
            </label>
          </div>

          {selected.kind === "text" && (
            <>
              <label className="block">
                <span className="block text-[12px] text-ink">Text</span>
                <textarea
                  value={selected.text.text}
                  disabled={selected.locked}
                  rows={3}
                  maxLength={600}
                  onChange={(event) =>
                    patchSelected({ text: { text: event.target.value } }, `text:${selected.id}`)
                  }
                  aria-label="Layer text"
                  className="mt-1 w-full resize-y rounded-lg border border-line bg-elevated/50 px-2.5 py-2 text-sm leading-relaxed text-ink outline-none transition-colors focus:border-accent/50 disabled:opacity-40"
                />
              </label>

              <div className="grid grid-cols-2 gap-2">
                <label className="block">
                  <span className="block text-[11px] text-muted">Font size</span>
                  <input
                    type="number"
                    min={8}
                    max={512}
                    value={selected.text.fontSize}
                    disabled={selected.locked}
                    onChange={(event) => {
                      if (event.target.value !== "") {
                        patchSelected({ text: { fontSize: Number(event.target.value) } });
                      }
                    }}
                    aria-label="Font size"
                    className="mt-1 w-full rounded-lg border border-line bg-elevated/50 px-2.5 py-1.5 text-sm text-ink outline-none transition-colors focus:border-accent/50 disabled:opacity-40"
                  />
                </label>
                <label className="block">
                  <span className="block text-[11px] text-muted">Colour</span>
                  <input
                    type="color"
                    value={selected.text.color}
                    disabled={selected.locked}
                    onChange={(event) => patchSelected({ text: { color: event.target.value } })}
                    aria-label="Text colour"
                    className="mt-1 h-9 w-full cursor-pointer rounded-lg border border-line bg-elevated/50 disabled:opacity-40"
                  />
                </label>
              </div>

              <div className="grid grid-cols-5 gap-1.5">
                <Chip
                  active={selected.text.bold}
                  disabled={selected.locked}
                  onClick={() => patchSelected({ text: { bold: !selected.text.bold } })}
                >
                  B
                </Chip>
                <Chip
                  active={selected.text.italic}
                  disabled={selected.locked}
                  onClick={() => patchSelected({ text: { italic: !selected.text.italic } })}
                >
                  I
                </Chip>
                {(["left", "center", "right"] as const).map((align) => (
                  <Chip
                    key={align}
                    active={selected.text.align === align}
                    disabled={selected.locked}
                    onClick={() => patchSelected({ text: { align } })}
                  >
                    {align === "left" ? "L" : align === "center" ? "C" : "R"}
                  </Chip>
                ))}
              </div>

              <div className="rounded-xl border border-line bg-elevated/40 p-2.5">
                <label className="flex items-center justify-between gap-2 text-[12px] text-ink">
                  Shadow
                  <input
                    type="checkbox"
                    checked={selected.text.shadow !== null}
                    disabled={selected.locked}
                    onChange={(event) =>
                      patchSelected({
                        text: { shadow: event.target.checked ? { ...DEFAULT_TEXT_SHADOW } : null },
                      })
                    }
                    className="accent-[var(--color-accent)]"
                  />
                </label>

                {selected.text.shadow && (
                  <div className="mt-2.5 space-y-2.5">
                    <label className="block">
                      <span className="block text-[11px] text-muted">Shadow colour</span>
                      <input
                        type="color"
                        value={selected.text.shadow.color}
                        disabled={selected.locked}
                        onChange={(event) =>
                          patchSelected(
                            { text: { shadow: { color: event.target.value } } },
                            `shadow-color:${selected.id}`,
                          )
                        }
                        aria-label="Shadow colour"
                        className="mt-1 h-8 w-full cursor-pointer rounded-lg border border-line bg-elevated/50 disabled:opacity-40"
                      />
                    </label>

                    <label className="block">
                      <span className="flex items-baseline justify-between text-[11px] text-muted">
                        Shadow blur
                        <span>{selected.text.shadow.blur}px</span>
                      </span>
                      <input
                        type="range"
                        min={0}
                        max={64}
                        step={1}
                        value={selected.text.shadow.blur}
                        disabled={selected.locked}
                        onChange={(event) =>
                          patchSelected(
                            { text: { shadow: { blur: Number(event.target.value) } } },
                            `shadow-blur:${selected.id}`,
                          )
                        }
                        aria-label="Shadow blur"
                        className="photo-range mt-1 w-full disabled:opacity-40"
                      />
                    </label>

                    <div className="grid grid-cols-2 gap-2">
                      <label className="block">
                        <span className="flex items-baseline justify-between text-[11px] text-muted">
                          Shadow X
                          <span>{selected.text.shadow.x}</span>
                        </span>
                        <input
                          type="range"
                          min={-32}
                          max={32}
                          step={1}
                          value={selected.text.shadow.x}
                          disabled={selected.locked}
                          onChange={(event) =>
                            patchSelected(
                              { text: { shadow: { x: Number(event.target.value) } } },
                              `shadow-x:${selected.id}`,
                            )
                          }
                          aria-label="Shadow horizontal offset"
                          className="photo-range mt-1 w-full disabled:opacity-40"
                        />
                      </label>
                      <label className="block">
                        <span className="flex items-baseline justify-between text-[11px] text-muted">
                          Shadow Y
                          <span>{selected.text.shadow.y}</span>
                        </span>
                        <input
                          type="range"
                          min={-32}
                          max={32}
                          step={1}
                          value={selected.text.shadow.y}
                          disabled={selected.locked}
                          onChange={(event) =>
                            patchSelected(
                              { text: { shadow: { y: Number(event.target.value) } } },
                              `shadow-y:${selected.id}`,
                            )
                          }
                          aria-label="Shadow vertical offset"
                          className="photo-range mt-1 w-full disabled:opacity-40"
                        />
                      </label>
                    </div>
                  </div>
                )}
              </div>
            </>
          )}

          {selected.kind === "shape" && (
            <>
              <div className="grid grid-cols-2 gap-2">
                <label className="block">
                  <span className="block text-[11px] text-muted">Fill</span>
                  <input
                    type="color"
                    value={selected.shape.fill}
                    disabled={selected.locked}
                    onChange={(event) => patchSelected({ shape: { fill: event.target.value } })}
                    aria-label="Shape fill colour"
                    className="mt-1 h-9 w-full cursor-pointer rounded-lg border border-line bg-elevated/50 disabled:opacity-40"
                  />
                </label>
                <label className="block">
                  <span className="block text-[11px] text-muted">Outline colour</span>
                  <input
                    type="color"
                    value={selected.shape.stroke || "#ffffff"}
                    disabled={selected.locked}
                    onChange={(event) => patchSelected({ shape: { stroke: event.target.value } })}
                    aria-label="Shape outline colour"
                    className="mt-1 h-9 w-full cursor-pointer rounded-lg border border-line bg-elevated/50 disabled:opacity-40"
                  />
                </label>
              </div>

              <label className="block">
                <span className="block text-[11px] text-muted">
                  Outline width - {selected.shape.strokeWidth}px
                </span>
                <input
                  type="range"
                  min={0}
                  max={40}
                  step={1}
                  value={selected.shape.strokeWidth}
                  disabled={selected.locked}
                  onChange={(event) =>
                    patchSelected({ shape: { strokeWidth: Number(event.target.value) } })
                  }
                  aria-label="Shape outline width"
                  className="photo-range mt-1 w-full disabled:opacity-40"
                />
              </label>
            </>
          )}
        </Section>
      )}
    </>
  );

  /* --- Render ----------------------------------------------------------- */

  return (
    <div className="flex h-full min-h-[600px] flex-col" onKeyDown={handleKeyDown}>
      {/* Top rail: identity, tools, history. */}
      <header className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line bg-surface/70 px-3 py-2">
        <span className="silver-chip flex size-8 shrink-0 items-center justify-center rounded-lg">
          <ImageIcon width={16} height={16} />
        </span>
        <span className="text-[13px] font-semibold text-ink">Photo Studio</span>

        {hasImage && (
          <span
            title={originalName}
            className="max-w-[170px] truncate rounded-full border border-line bg-elevated px-2 py-0.5 text-[11px] text-muted"
          >
            {originalName} · {doc.outputWidth}×{doc.outputHeight}
          </span>
        )}

        <div className="flex flex-wrap items-center gap-1 sm:mx-auto" role="group" aria-label="Editing tools">
          {TOOLS.map(({ id, label, Icon, title }) => (
            <button
              key={id}
              type="button"
              disabled={!hasImage}
              aria-pressed={tool === id}
              title={title}
              onClick={() => handleToolChange(id)}
              className={cn(
                "flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-[12px] font-medium transition-colors active:scale-95 disabled:cursor-not-allowed disabled:opacity-40",
                tool === id
                  ? "border-accent/60 bg-accent/15 text-accent"
                  : "border-line bg-elevated/60 text-muted hover:border-line-strong hover:text-ink",
              )}
            >
              <Icon width={15} height={15} />
              <span className="hidden lg:inline">{label}</span>
            </button>
          ))}
        </div>

        <div className="ml-auto flex items-center gap-1">
          <RailButton label="Undo (Ctrl+Z)" disabled={!canUndo(history)} onClick={undo}>
            <UndoIcon width={16} height={16} />
          </RailButton>
          <RailButton label="Redo (Ctrl+Shift+Z)" disabled={!canRedo(history)} onClick={redo}>
            <RedoIcon width={16} height={16} />
          </RailButton>
          <RailButton
            label="Reset all edits"
            disabled={!hasImage || (!canUndo(history) && !canRedo(history))}
            onClick={resetAll}
          >
            <RefreshIcon width={16} height={16} />
          </RailButton>
        </div>
      </header>

      {notice !== null && (
        <div className="flex items-start gap-2 border-b border-line bg-elevated/60 px-4 py-2">
          <InfoIcon width={14} height={14} className="mt-0.5 shrink-0 text-muted" />
          <p className="flex-1 text-[12px] leading-relaxed text-muted">{notice}</p>
          <button
            type="button"
            onClick={() => setNotice(null)}
            aria-label="Dismiss notice"
            className="rounded p-0.5 text-muted transition-colors hover:text-ink"
          >
            <CloseIcon width={13} height={13} />
          </button>
        </div>
      )}

      {failure !== null && (
        <div
          role="alert"
          className="flex items-start gap-2 border-b border-red-500/30 bg-red-500/10 px-4 py-2"
        >
          <p className="flex-1 text-[12.5px] leading-relaxed text-red-300">{failure}</p>
          <button
            type="button"
            onClick={() => setFailure(null)}
            aria-label="Dismiss error"
            className="rounded p-0.5 text-red-300 transition-colors hover:text-red-200"
          >
            <CloseIcon width={13} height={13} />
          </button>
        </div>
      )}

      {!guideDismissed && hasImage && (
        <div className="flex items-start gap-2 border-b border-line bg-accent/[0.06] px-4 py-2">
          <InfoIcon width={14} height={14} className="mt-0.5 shrink-0 text-accent" />
          <p className="flex-1 text-[12px] leading-relaxed text-muted">
            <span className="font-medium text-ink">Quick start:</span> Drop a photo on the canvas,
            pick a tool above (Crop, Text, Stickers, Collage), edit, then Export. Everything undoes
            with the arrow buttons - and nothing ever leaves this browser.
          </p>
          <button
            type="button"
            onClick={dismissGuide}
            aria-label="Dismiss quick start tip"
            className="rounded p-0.5 text-muted transition-colors hover:text-ink"
          >
            <CloseIcon width={13} height={13} />
          </button>
        </div>
      )}

      {/* Three-zone body: workbench and context panel. */}
      <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
        <div
          className="flex min-h-[320px] flex-1 items-center justify-center overflow-auto bg-canvas p-4 lg:min-h-0"
          onDragOver={(event) => {
            event.preventDefault();
            setDragOver(true);
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(event) => {
            event.preventDefault();
            setDragOver(false);
            const file = event.dataTransfer.files?.[0];
            if (file) void loadFile(file);
          }}
        >
          {!hasImage ? (
            <div
              className={cn(
                "flex w-full max-w-md flex-col items-center rounded-2xl border-2 border-dashed px-6 py-12 text-center transition-colors",
                dragOver
                  ? "border-accent bg-accent/10"
                  : "border-line-strong bg-surface/40",
              )}
            >
              <span className="silver-chip flex size-12 items-center justify-center rounded-2xl">
                <ImageIcon width={22} height={22} />
              </span>
              <h2 className="mt-4 text-base font-semibold text-ink">Open a photo to start editing</h2>
              <p className="mt-2 text-[13px] leading-relaxed text-muted">
                PNG, JPG or WEBP up to {formatFileSize(MAX_IMAGE_BYTES)}. Crop it, tune it, layer
                text and shapes on top, then export - all locally.
              </p>
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => fileInputRef.current?.click()}
                className="mt-5 flex items-center gap-2 rounded-xl bg-accent px-5 py-2.5 text-sm font-medium text-white shadow-md shadow-accent/25 transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <PlusIcon width={16} height={16} />
                {busy === "loading" ? "Decoding..." : "Choose photo"}
              </button>
              <p className="mt-3 text-[12px] text-muted">or drop an image anywhere on this panel</p>
              <p className="mt-5 text-[11.5px] leading-relaxed text-muted/90">{LOCAL_NOTE}</p>
            </div>
          ) : (
            <div className="photo-checker relative rounded-lg shadow-2xl shadow-black/40 ring-1 ring-line-strong/60">
              <canvas
                ref={canvasRef}
                role="img"
                aria-label="Photo editing canvas"
                style={{ touchAction: "none" }}
                className={cn(
                  "block max-h-[58vh] max-w-[88vw] lg:max-h-[calc(100vh-250px)] lg:max-w-[56vw]",
                  tool === "crop"
                    ? "cursor-crosshair"
                    : tool === "move"
                      ? "cursor-move"
                      : "cursor-default",
                )}
                onPointerDown={handlePointerDown}
                onPointerMove={handlePointerMove}
                onPointerUp={handlePointerEnd}
                onPointerCancel={handlePointerEnd}
              />
              {busy === "loading" && (
                <div className="absolute inset-0 flex items-center justify-center rounded-lg bg-canvas/75">
                  <span role="status" className="text-[13px] text-ink">
                    Decoding your photo...
                  </span>
                </div>
              )}
            </div>
          )}
        </div>

        <aside className="w-full shrink-0 overflow-y-auto border-t border-line bg-surface lg:w-[320px] lg:border-t-0 lg:border-l">
          {panel}

          <div className="px-4 pb-5 pt-4">
            <button
              type="button"
              onClick={onBack}
              className="flex w-full items-center justify-center gap-2 rounded-xl border border-line bg-elevated px-4 py-2.5 text-sm font-medium text-ink transition-colors hover:border-line-strong active:scale-[0.99]"
            >
              <ArrowLeftIcon width={16} height={16} />
              Back to Creator Studio
            </button>
          </div>
        </aside>
      </div>

      <input
        ref={fileInputRef}
        type="file"
        accept={IMAGE_INPUT_ACCEPT}
        aria-label="Open a photo"
        className="hidden"
        onChange={(event) => {
          const file = event.target.files?.[0];
          if (file) void loadFile(file);
          event.target.value = "";
        }}
      />
      <input
        ref={collageInputRef}
        type="file"
        accept={IMAGE_INPUT_ACCEPT}
        aria-label="Choose a photo for this collage slot"
        className="hidden"
        onChange={(event) => {
          const file = event.target.files?.[0];
          if (file) void addPhotoToSlot(collageSlotRef.current, file);
          event.target.value = "";
        }}
      />
    </div>
  );
}

/* --- Small local building blocks --------------------------------------- */

/**
 * photoLogic's layer operations only toggle base fields and spread the layer
 * object, so the editor's extra content survives untouched - this just
 * re-widens the typed array on the way back into the document.
 */
function toEditorLayers(layers: readonly Layer[]): EditorLayer[] {
  return layers as EditorLayer[];
}

function Section({
  title,
  action,
  children,
}: {
  title: string;
  action?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section className="border-b border-line px-4 py-4 last:border-b-0">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-[11px] font-medium uppercase tracking-[0.14em] text-muted">{title}</h3>
        {action}
      </div>
      <div className="mt-3 space-y-3">{children}</div>
    </section>
  );
}

function Chip({
  active,
  disabled,
  onClick,
  children,
}: {
  active: boolean;
  disabled?: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      aria-pressed={active}
      onClick={onClick}
      className={cn(
        "rounded-lg border px-2 py-1.5 text-[11.5px] font-medium transition-colors active:scale-95 disabled:cursor-not-allowed disabled:opacity-40",
        active
          ? "border-accent/60 bg-accent/15 text-accent"
          : "border-line bg-elevated/60 text-muted hover:border-line-strong hover:text-ink",
      )}
    >
      {children}
    </button>
  );
}

function ToolButton({
  label,
  Icon,
  onClick,
}: {
  label: string;
  Icon: ComponentType<SVGProps<SVGSVGElement>>;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex flex-col items-center gap-1 rounded-xl border border-line bg-elevated px-2 py-2.5 text-[11px] font-medium text-ink transition-colors hover:border-accent/50 active:scale-95"
    >
      <Icon width={17} height={17} className="text-accent" />
      {label}
    </button>
  );
}

function RailButton({
  label,
  disabled,
  onClick,
  children,
}: {
  label: string;
  disabled?: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      aria-label={label}
      title={label}
      className="flex size-8 items-center justify-center rounded-lg border border-line bg-elevated/60 text-muted transition-colors hover:border-line-strong hover:text-ink disabled:cursor-not-allowed disabled:opacity-35"
    >
      {children}
    </button>
  );
}

function RowButton({
  label,
  disabled,
  danger,
  onClick,
  children,
}: {
  label: string;
  disabled?: boolean;
  danger?: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      aria-label={label}
      title={label}
      className={cn(
        "flex size-6 shrink-0 items-center justify-center rounded-md border transition-colors active:scale-90 disabled:cursor-not-allowed disabled:opacity-30",
        danger
          ? "border-red-500/30 text-red-300 hover:bg-red-500/15"
          : "border-line text-muted hover:border-line-strong hover:text-ink",
      )}
    >
      {children}
    </button>
  );
}

/* --- Canvas painting --------------------------------------------------- */

/** Records a layer's drawn bounds (measured text included) for hit-testing. */
function rememberBounds(
  bounds: Map<string, CanvasBounds> | undefined,
  id: string,
  value: CanvasBounds,
) {
  bounds?.set(id, value);
}

/**
 * The document's one paint path, shared by the preview and the export: photo
 * (crop -> rotation/mirror -> filter) first, then layers in stack order with
 * their own colours - adjustments never touch overlay text or shapes.
 */
function drawDocument(
  context: CanvasRenderingContext2D,
  doc: PhotoDocument,
  source: CanvasImageSource,
  bounds?: Map<string, CanvasBounds>,
): void {
  const crop = doc.crop;
  const quarterTurn = doc.transform.rotation === 90 || doc.transform.rotation === 270;
  const naturalWidth = quarterTurn ? crop.height : crop.width;
  const scale = naturalWidth > 0 ? doc.outputWidth / naturalWidth : 1;

  context.clearRect(0, 0, doc.outputWidth, doc.outputHeight);

  context.save();
  if ("filter" in context) context.filter = buildFilterString(doc.adjustments);
  context.translate(doc.outputWidth / 2, doc.outputHeight / 2);
  context.rotate((doc.transform.rotation * Math.PI) / 180);
  context.scale(doc.transform.flipH ? -1 : 1, doc.transform.flipV ? -1 : 1);
  context.scale(scale, scale);
  context.drawImage(
    source,
    crop.x,
    crop.y,
    crop.width,
    crop.height,
    -crop.width / 2,
    -crop.height / 2,
    crop.width,
    crop.height,
  );
  context.restore();

  for (const layer of doc.layers) {
    if (!layer.visible) continue;
    context.save();
    context.globalAlpha = layer.opacity;
    if (layer.kind === "text") drawTextLayer(context, layer, bounds);
    else drawShapeLayer(context, layer, bounds);
    context.restore();
  }
}

function drawTextLayer(
  context: CanvasRenderingContext2D,
  layer: EditorLayer & { kind: "text" },
  bounds?: Map<string, CanvasBounds>,
): void {
  const { text } = layer;
  const lines = text.text.split("\n");
  const lineHeight = Math.round(text.fontSize * 1.3);

  context.font = `${text.italic ? "italic " : ""}${text.bold ? "700 " : ""}${text.fontSize}px ${PHOTO_FONT_STACK}`;
  context.textAlign = text.align;
  context.textBaseline = "top";
  context.fillStyle = text.color;

  // The optional drop shadow, applied to every line of this layer.
  if (text.shadow) {
    context.shadowColor = text.shadow.color;
    context.shadowBlur = text.shadow.blur;
    context.shadowOffsetX = text.shadow.x;
    context.shadowOffsetY = text.shadow.y;
  } else {
    context.shadowColor = "transparent";
    context.shadowBlur = 0;
    context.shadowOffsetX = 0;
    context.shadowOffsetY = 0;
  }

  let widest = 0;
  for (const line of lines) widest = Math.max(widest, context.measureText(line).width);

  const anchorX =
    text.align === "left"
      ? layer.x
      : text.align === "right"
        ? layer.x + layer.width
        : layer.x + layer.width / 2;

  lines.forEach((line, index) => {
    context.fillText(line, anchorX, layer.y + index * lineHeight);
  });

  const measuredLeft =
    text.align === "left" ? anchorX : text.align === "right" ? anchorX - widest : anchorX - widest / 2;
  const left = Math.min(layer.x, measuredLeft);
  const right = Math.max(layer.x + layer.width, measuredLeft + widest);

  rememberBounds(bounds, layer.id, {
    x: left,
    y: layer.y,
    width: Math.max(1, right - left),
    height: Math.max(layer.height, lines.length * lineHeight),
  });
}

function drawShapeLayer(
  context: CanvasRenderingContext2D,
  layer: EditorLayer & { kind: "shape" },
  bounds?: Map<string, CanvasBounds>,
): void {
  const { x, y, width, height } = layer;
  const style = layer.shape;

  context.fillStyle = style.fill;

  // Stickers are SVG path data on a 24x24 grid, scaled into the layer box.
  const sticker = getSticker(style.shape);
  if (sticker) {
    const path = new Path2D(sticker.path);
    const scaleX = width / 24;
    const scaleY = height / 24;
    context.save();
    context.translate(x, y);
    context.scale(scaleX, scaleY);
    context.fill(path);
    if (style.strokeWidth > 0 && style.stroke.length > 0) {
      context.strokeStyle = style.stroke;
      // Counter the non-uniform scale so the outline stays even.
      context.lineWidth = style.strokeWidth / Math.max(scaleX, scaleY);
      context.stroke(path);
    }
    context.restore();
    rememberBounds(bounds, layer.id, { x, y, width, height });
    return;
  }

  context.beginPath();

  if (style.shape === "ellipse") {
    context.ellipse(
      x + width / 2,
      y + height / 2,
      Math.max(0.5, width / 2),
      Math.max(0.5, height / 2),
      0,
      0,
      Math.PI * 2,
    );
    context.closePath();
  } else if (style.shape === "triangle") {
    context.moveTo(x + width / 2, y);
    context.lineTo(x + width, y + height);
    context.lineTo(x, y + height);
    context.closePath();
  } else {
    const radius = Math.min(8, width / 4, height / 4);
    if (typeof context.roundRect === "function") {
      context.roundRect(x, y, width, height, radius);
    } else {
      context.rect(x, y, width, height);
    }
  }

  context.fill();

  if (style.strokeWidth > 0 && style.stroke.length > 0) {
    context.strokeStyle = style.stroke;
    context.lineWidth = style.strokeWidth;
    context.stroke();
  }

  rememberBounds(bounds, layer.id, { x, y, width, height });
}

/** Dashed accent outline around the selected layer. */
function drawSelection(
  context: CanvasRenderingContext2D,
  bounds: CanvasBounds,
  canvasWidth: number,
): void {
  const line = Math.max(1, Math.round(canvasWidth / 600));

  context.save();
  context.strokeStyle = "#7c6bff";
  context.lineWidth = line;
  context.setLineDash([line * 4, line * 3]);
  context.strokeRect(
    bounds.x - line,
    bounds.y - line,
    bounds.width + line * 2,
    bounds.height + line * 2,
  );
  context.restore();
}

/**
 * Crop mode: the untouched source photo with the chosen frame lifted out of a
 * dimmed surround, plus rule-of-thirds guides inside the frame.
 */
function drawCropView(
  context: CanvasRenderingContext2D,
  source: HTMLCanvasElement,
  draft: CropRect | null,
): void {
  const width = source.width;
  const height = source.height;
  const line = Math.max(1, Math.round(Math.min(width, height) / 400));

  context.clearRect(0, 0, width, height);
  context.drawImage(source, 0, 0);
  if (!draft || draft.width < 1 || draft.height < 1) return;

  context.fillStyle = "rgba(6, 6, 12, 0.62)";
  context.fillRect(0, 0, width, draft.y);
  context.fillRect(0, draft.y + draft.height, width, height - draft.y - draft.height);
  context.fillRect(0, draft.y, draft.x, draft.height);
  context.fillRect(draft.x + draft.width, draft.y, width - draft.x - draft.width, draft.height);

  context.strokeStyle = "rgba(255, 255, 255, 0.92)";
  context.lineWidth = line;
  context.strokeRect(
    draft.x + line / 2,
    draft.y + line / 2,
    Math.max(1, draft.width - line),
    Math.max(1, draft.height - line),
  );

  context.strokeStyle = "rgba(255, 255, 255, 0.4)";
  context.lineWidth = line;

  for (const step of [1, 2]) {
    const guideX = draft.x + (draft.width * step) / 3;
    const guideY = draft.y + (draft.height * step) / 3;

    context.beginPath();
    context.moveTo(guideX, draft.y);
    context.lineTo(guideX, draft.y + draft.height);
    context.stroke();

    context.beginPath();
    context.moveTo(draft.x, guideY);
    context.lineTo(draft.x + draft.width, guideY);
    context.stroke();
  }
}
