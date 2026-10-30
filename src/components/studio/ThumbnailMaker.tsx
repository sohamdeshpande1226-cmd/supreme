"use client";

import { useEffect, useRef, useState } from "react";
import {
  ArrowLeftIcon,
  DownloadIcon,
  InfoIcon,
  LayersIcon,
  RefreshIcon,
  SparkIcon,
} from "@/components/icons";
import { ChatApiError, ChatCancelledError } from "@/lib/chat/api";
import { cn } from "@/lib/utils";
import {
  MAX_OVERLAY_LENGTH,
  MAX_SUBJECT_LENGTH,
  THUMBNAIL_STYLES,
  overlayFontSize,
  thumbnailFileName,
} from "./thumbnailLogic";

/** Which request is in flight, so loading copy knows the intent. */
type BusyKind = "generate" | "regenerate";

/** Short-lived confirmation shown next to the result actions. */
type Feedback = "downloaded" | "download-failed";

const FEEDBACK_COPY: Record<Feedback, string> = {
  downloaded: "Downloaded as a .png file.",
  "download-failed": "Download failed - the thumbnail could not be saved.",
};

const BUSY_COPY: Record<BusyKind, string> = {
  generate: "Painting your thumbnail...",
  regenerate: "Painting a new version...",
};

const FEEDBACK_MS = 2_400;

/** Above the browser's timeout is impossible - the server answers first. */
const REQUEST_TIMEOUT_MS = 90_000;

/** Carries the server's `code` so billing rejections read as an account state. */
class ThumbnailApiError extends ChatApiError {
  readonly billing: boolean;

  constructor(message: string, billing = false) {
    super(message);
    this.billing = billing;
  }
}

interface ThumbnailResult {
  /** Data URL of the REAL image returned by the server - never constructed locally. */
  dataUrl: string;
}

/**
 * Calls our own image endpoint. The API key stays on the server; this file
 * only knows the URL, exactly like the chat caller.
 */
async function requestThumbnail(
  subject: string,
  styleId: string,
  externalSignal?: AbortSignal,
): Promise<ThumbnailResult> {
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  let wasCancelled = false;

  function handleExternalAbort() {
    wasCancelled = true;
    controller.abort();
  }

  if (externalSignal) {
    if (externalSignal.aborted) handleExternalAbort();
    else externalSignal.addEventListener("abort", handleExternalAbort, { once: true });
  }

  let response: Response;

  try {
    response = await fetch("/api/thumbnail", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: controller.signal,
      body: JSON.stringify({ prompt: subject, style: styleId }),
    });
  } catch (error) {
    if (wasCancelled) {
      throw new ChatCancelledError("Generation stopped.");
    }

    if (error instanceof DOMException && error.name === "AbortError") {
      throw new ChatApiError("Thumbnail creation took too long. Please try again.");
    }

    throw new ChatApiError(
      "Could not reach the Supreme AI server. Check that the development server is running.",
    );
  } finally {
    window.clearTimeout(timeout);
    externalSignal?.removeEventListener("abort", handleExternalAbort);
  }

  let body: unknown;

  try {
    body = await response.json();
  } catch {
    throw new ChatApiError(
      `The Supreme AI server returned an unexpected response (status ${response.status}).`,
    );
  }

  if (!response.ok) {
    const errorBody = (body ?? {}) as { error?: unknown; code?: unknown };

    throw new ThumbnailApiError(
      typeof errorBody.error === "string" && errorBody.error.length > 0
        ? errorBody.error
        : `Supreme AI could not create the thumbnail (status ${response.status}).`,
      errorBody.code === "image-billing-required",
    );
  }

  const successBody = (body ?? {}) as { image?: unknown; mimeType?: unknown };

  if (typeof successBody.image !== "string" || successBody.image.length === 0) {
    throw new ChatApiError("The server returned an empty thumbnail.");
  }

  const mimeType =
    typeof successBody.mimeType === "string" && successBody.mimeType.startsWith("image/")
      ? successBody.mimeType
      : "image/png";

  return { dataUrl: `data:${mimeType};base64,${successBody.image}` };
}

/**
 * The working AI Thumbnail Maker, reached from its card in Creator Studio.
 *
 * Every preview comes from a real request to POST /api/thumbnail: the server
 * holds the key, applies origin checks and rate limits, and returns image
 * bytes or an honest error. If generation is unavailable (image generation
 * not enabled on the account), the tool says exactly that - it never draws a
 * placeholder and passes it off as a result.
 *
 * The optional title is drawn LOCALLY on the canvas over the real image, so
 * lettering stays crisp without asking the service to render text.
 */
export function ThumbnailMaker({ onBack }: { onBack: () => void }) {
  const [subject, setSubject] = useState("");
  const [styleId, setStyleId] = useState(THUMBNAIL_STYLES[0]!.id);
  const [overlay, setOverlay] = useState("");

  const [result, setResult] = useState<ThumbnailResult | null>(null);

  const [busy, setBusy] = useState<BusyKind | null>(null);
  const [error, setError] = useState<{ message: string; billing: boolean } | null>(null);
  const [lastAction, setLastAction] = useState<BusyKind | null>(null);
  const [feedback, setFeedback] = useState<Feedback | null>(null);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const feedbackTimerRef = useRef<number | null>(null);

  // Cancel any in-flight request or pending feedback when the tool is left.
  useEffect(() => {
    return () => {
      if (feedbackTimerRef.current !== null) window.clearTimeout(feedbackTimerRef.current);
      abortRef.current?.abort();
    };
  }, []);

  const trimmedSubject = subject.trim();
  const trimmedOverlay = overlay.trim();

  const canGenerate = trimmedSubject.length > 0 && busy === null;
  const canRegenerate = result !== null && trimmedSubject.length > 0 && busy === null;

  function showFeedback(kind: Feedback) {
    setFeedback(kind);

    if (feedbackTimerRef.current !== null) window.clearTimeout(feedbackTimerRef.current);

    feedbackTimerRef.current = window.setTimeout(() => {
      setFeedback(null);
      feedbackTimerRef.current = null;
    }, FEEDBACK_MS);
  }

  /**
   * Redraws the canvas from the real image (and the local title overlay).
   *
   * Runs whenever a new result arrives or the title changes; on failure an
   * honest error replaces the preview rather than leaving a broken canvas.
   */
  useEffect(() => {
    if (result === null) return;

    const canvas = canvasRef.current;
    if (!canvas) return;

    const image = new Image();
    let cancelled = false;

    image.onload = () => {
      if (cancelled) return;

      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;

      const context = canvas.getContext("2d");
      if (!context) {
        setError({
          message: "Your browser could not draw the preview. Try downloading instead.",
          billing: false,
        });
        return;
      }

      context.drawImage(image, 0, 0);

      if (trimmedOverlay.length > 0) {
        drawTitle(context, canvas.width, canvas.height, trimmedOverlay);
      }
    };

    image.onerror = () => {
      if (cancelled) return;
      setError({
        message: "The generated image could not be displayed. Please generate it again.",
        billing: false,
      });
    };

    image.src = result.dataUrl;

    return () => {
      cancelled = true;
    };
  }, [result, trimmedOverlay]);

  /** Runs one request. The result is committed only after it actually arrives. */
  async function run(kind: BusyKind) {
    const controller = new AbortController();
    abortRef.current = controller;

    setBusy(kind);
    setError(null);
    setFeedback(null);
    setLastAction(kind);

    try {
      const next = await requestThumbnail(trimmedSubject, styleId, controller.signal);
      setResult(next);
    } catch (caught) {
      // A cancelled request is a normal outcome: keep whatever is on screen.
      if (!(caught instanceof ChatCancelledError)) {
        setError(
          caught instanceof ThumbnailApiError
            ? { message: caught.message, billing: caught.billing }
            : caught instanceof ChatApiError
              ? { message: caught.message, billing: false }
              : {
                  message: "Something went wrong while creating your thumbnail. Please try again.",
                  billing: false,
                },
        );
      }
    } finally {
      abortRef.current = null;
      setBusy(null);
    }
  }

  function handleGenerate() {
    if (!canGenerate) return;
    void run("generate");
  }

  function handleRegenerate() {
    if (!canRegenerate) return;
    void run("regenerate");
  }

  /** Retries the action that produced the visible error, with the same inputs. */
  function handleRetry() {
    if (busy) return;
    void run(lastAction === "regenerate" && result !== null ? "regenerate" : "generate");
  }

  function handleCancel() {
    abortRef.current?.abort();
  }

  function handleDownload() {
    const canvas = canvasRef.current;
    if (!canvas || result === null) return;

    try {
      // The canvas holds the real image (plus the local title if one is set),
      // so one PNG path always matches exactly what the preview shows.
      canvas.toBlob((blob) => {
        if (!blob) {
          showFeedback("download-failed");
          return;
        }

        const url = URL.createObjectURL(blob);

        const anchor = document.createElement("a");
        anchor.href = url;
        anchor.download = thumbnailFileName();
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();

        // Revoked after the click has had time to start the download.
        window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
        showFeedback("downloaded");
      }, "image/png");
    } catch {
      showFeedback("download-failed");
    }
  }

  return (
    <div className="animate-fade mx-auto w-full max-w-3xl px-4 py-9 sm:px-8 sm:py-12">
      <div className="flex items-start gap-4">
        <span className="silver-chip flex size-12 shrink-0 items-center justify-center rounded-2xl">
          <LayersIcon width={22} height={22} strokeWidth={1.8} />
        </span>

        <div className="min-w-0">
          <p className="text-[11px] font-medium tracking-[0.2em] text-muted uppercase">
            Creator Studio
          </p>
          <h1 className="mt-1 text-2xl font-semibold tracking-tight text-ink sm:text-3xl">
            AI Thumbnail Maker
          </h1>
          <p className="mt-2 text-sm leading-relaxed text-muted">
            Describe your video, pick a style, and get a real thumbnail image you can download as
            a PNG.
          </p>
        </div>
      </div>

      {/* Honest note about how images are produced and what can block them. */}
      <div className="mt-5 flex gap-3 rounded-xl border border-line bg-elevated/60 px-4 py-3">
        <InfoIcon width={16} height={16} className="mt-0.5 shrink-0 text-muted" />
        <p className="text-[12.5px] leading-relaxed text-muted">
          Images are created on demand by the connected image service - this tool never shows
          placeholders. Image generation must be enabled on the account behind this app (billing
          turned on); if it is not, Generate reports that restriction plainly until it is enabled.
        </p>
      </div>

      {/* --- Form ------------------------------------------------------- */}

      <section className="mt-6 rounded-2xl border border-line bg-surface p-5 sm:p-6">
        <label className="block">
          <span className="block text-sm text-ink">What is the video about?</span>
          <textarea
            value={subject}
            onChange={(event) => setSubject(event.target.value)}
            maxLength={MAX_SUBJECT_LENGTH}
            rows={3}
            placeholder="e.g. I built a robot that cooks breakfast"
            aria-label="Video subject or title"
            className="mt-1.5 max-h-48 w-full resize-y rounded-lg border border-line bg-elevated/40 px-3 py-2 text-sm leading-relaxed text-ink outline-none transition-colors placeholder:text-muted focus:border-accent/50"
          />
          <span className="mt-1 block text-right text-[11px] text-muted">
            {subject.length}/{MAX_SUBJECT_LENGTH}
          </span>
        </label>

        <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2">
          <label className="block">
            <span className="block text-sm text-ink">Style</span>
            <select
              value={styleId}
              onChange={(event) => setStyleId(event.target.value)}
              className="mt-1.5 w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm text-ink outline-none transition-colors focus:border-accent/50"
            >
              {THUMBNAIL_STYLES.map((style) => (
                <option key={style.id} value={style.id}>
                  {style.label}
                </option>
              ))}
            </select>
          </label>

          <label className="block">
            <span className="block text-sm text-ink">Text on the thumbnail (optional)</span>
            <input
              type="text"
              value={overlay}
              onChange={(event) => setOverlay(event.target.value)}
              maxLength={MAX_OVERLAY_LENGTH}
              placeholder="e.g. I BUILT A ROBOT"
              aria-label="Text on the thumbnail"
              className="mt-1.5 w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm text-ink outline-none transition-colors placeholder:text-muted focus:border-accent/50"
            />
            <span className="mt-1 block text-right text-[11px] text-muted">
              {overlay.length}/{MAX_OVERLAY_LENGTH}
            </span>
          </label>
        </div>

        <div className="mt-5 flex flex-col gap-2 sm:flex-row sm:items-center">
          <button
            type="button"
            onClick={handleGenerate}
            disabled={!canGenerate}
            className="flex w-full items-center justify-center gap-2 rounded-xl bg-accent px-5 py-2.5 text-sm font-medium text-white shadow-md shadow-accent/25 transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50 sm:w-auto"
          >
            <SparkIcon width={16} height={16} />
            Generate Thumbnail
          </button>

          {busy !== null && (
            <button
              type="button"
              onClick={handleCancel}
              className="w-full rounded-xl border border-line bg-elevated px-5 py-2.5 text-sm font-medium text-ink transition-colors hover:border-line-strong sm:w-auto"
            >
              Stop
            </button>
          )}
        </div>

        <p className="mt-3 text-[12px] leading-relaxed text-muted">
          Titles drawn in the text field are painted over the image in your browser when you
          preview and download, so they stay sharp on any thumbnail.
        </p>
      </section>

      {/* --- Result ----------------------------------------------------- */}

      <section className="mt-6 rounded-2xl border border-line bg-surface p-5 sm:p-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <InfoIcon width={16} height={16} className="shrink-0 text-muted" />
            <h2 className="text-sm font-semibold text-ink">Result</h2>
          </div>

          {result !== null && (
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={handleDownload}
                disabled={busy !== null}
                aria-label="Download thumbnail as a PNG file"
                className="flex items-center gap-1.5 rounded-lg border border-line bg-elevated px-2.5 py-1.5 text-[12px] font-medium text-ink transition-colors hover:border-line-strong disabled:cursor-not-allowed disabled:opacity-50"
              >
                <DownloadIcon width={14} height={14} />
                Download
              </button>

              <button
                type="button"
                onClick={handleRegenerate}
                disabled={!canRegenerate}
                aria-label="Generate a different thumbnail"
                className="flex items-center gap-1.5 rounded-lg border border-line bg-elevated px-2.5 py-1.5 text-[12px] font-medium text-ink transition-colors hover:border-line-strong disabled:cursor-not-allowed disabled:opacity-50"
              >
                <RefreshIcon
                  width={14}
                  height={14}
                  className={busy === "regenerate" ? "animate-spin" : undefined}
                />
                Regenerate
              </button>
            </div>
          )}
        </div>

        {feedback !== null && (
          <p
            role="status"
            aria-live="polite"
            className={cn(
              "mt-2 text-[12px]",
              feedback === "downloaded" ? "text-accent" : "text-red-400",
            )}
          >
            {FEEDBACK_COPY[feedback]}
          </p>
        )}

        {error !== null && (
          <div
            role="alert"
            className={cn(
              "mt-4 rounded-xl border px-4 py-3",
              error.billing
                ? "border-amber-500/40 bg-amber-500/10"
                : "border-red-500/30 bg-red-500/10",
            )}
          >
            <p
              className={cn(
                "text-[13px] leading-relaxed",
                error.billing ? "text-amber-300" : "text-red-400",
              )}
            >
              {error.message}
            </p>
            <button
              type="button"
              onClick={handleRetry}
              disabled={busy !== null}
              className={cn(
                "mt-2.5 rounded-lg border px-3 py-1.5 text-[12px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50",
                error.billing
                  ? "border-amber-500/40 text-amber-200 hover:bg-amber-500/15"
                  : "border-red-500/40 text-red-300 hover:bg-red-500/15",
              )}
            >
              Try again
            </button>
          </div>
        )}

        {busy !== null && (
          <div
            role="status"
            aria-label={BUSY_COPY[busy]}
            className="mt-4 flex items-center gap-3 rounded-xl border border-line bg-elevated/60 px-4 py-3"
          >
            <span className="flex items-center gap-1.5" aria-hidden="true">
              {[0, 1, 2].map((index) => (
                <span
                  key={index}
                  className="typing-dot size-1.5 rounded-full"
                  style={{ animationDelay: `${index * 200}ms` }}
                />
              ))}
            </span>
            <span className="text-[13px] text-muted">{BUSY_COPY[busy]}</span>
          </div>
        )}

        {result !== null ? (
          <figure className="mt-4 overflow-hidden rounded-xl border border-line bg-elevated/50 p-2">
            <canvas
              ref={canvasRef}
              role="img"
              aria-label="Generated thumbnail preview"
              className="h-auto w-full rounded-lg"
            />
            <figcaption className="mt-2 px-1 pb-1 text-[11px] text-muted">
              Real image from the connected service
              {trimmedOverlay.length > 0 ? " with your title drawn over it" : ""}.
            </figcaption>
          </figure>
        ) : (
          busy === null &&
          error === null && (
            <p className="mt-4 rounded-xl border border-dashed border-line bg-elevated/40 px-4 py-6 text-center text-[13px] leading-relaxed text-muted">
              Nothing here yet. Describe your video above and press Generate Thumbnail.
            </p>
          )
        )}
      </section>

      <button
        type="button"
        onClick={onBack}
        className="mt-7 flex w-full items-center justify-center gap-2 rounded-xl border border-line bg-surface px-4 py-2.5 text-sm font-medium text-ink transition-colors hover:border-line-strong hover:bg-elevated active:scale-[0.99]"
      >
        <ArrowLeftIcon width={16} height={16} />
        Back to Creator Studio
      </button>
    </div>
  );
}

/**
 * Draws the optional title over the real image: heavy weight, dark outline
 * for contrast on any background, auto-shrunk when the text is wider than
 * the canvas. All sizing derives from the canvas, so any returned image
 * dimensions keep the same proportions.
 */
function drawTitle(
  context: CanvasRenderingContext2D,
  width: number,
  height: number,
  text: string,
): void {
  const family = 'system-ui, -apple-system, "Segoe UI", sans-serif';
  const baseSize = overlayFontSize(width);

  context.font = `900 ${baseSize}px ${family}`;

  const maxWidth = width * 0.92;
  const measured = context.measureText(text).width;
  const fitted = measured > maxWidth ? Math.floor(baseSize * (maxWidth / measured)) : baseSize;
  const size = Math.max(14, fitted);

  context.font = `900 ${size}px ${family}`;
  context.textAlign = "center";
  context.textBaseline = "alphabetic";
  context.lineJoin = "round";
  context.lineWidth = Math.max(3, Math.round(size / 7));
  context.strokeStyle = "rgba(0, 0, 0, 0.85)";
  context.fillStyle = "#ffffff";

  const x = width / 2;
  const y = height - size * 0.6;

  context.strokeText(text, x, y);
  context.fillText(text, x, y);
}
