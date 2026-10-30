"use client";

import { useEffect, useRef, useState } from "react";
import { ArrowLeftIcon, ChartIcon, InfoIcon, SparkIcon } from "@/components/icons";
import { ChatApiError, ChatCancelledError } from "@/lib/chat/api";
import { cn } from "@/lib/utils";
import {
  ANALYSIS_FOCUS,
  FILE_INPUT_ACCEPT,
  MAX_VIDEO_BYTES,
  MAX_VIDEO_SECONDS,
  DEFAULT_FOCUS_IDS,
  secondsToTimestamp,
  validateVideoFile,
} from "./videoLogic";

/** Above the browser's own deadline is impossible - the server answers first. */
const REQUEST_TIMEOUT_MS = 150_000;

/** Carries the server's `code` so quota and file rejections read differently. */
class VideoApiError extends ChatApiError {
  readonly kind: "quota" | "unsupported" | "generic";

  constructor(message: string, kind: "quota" | "unsupported" | "generic" = "generic") {
    super(message);
    this.kind = kind;
  }
}

interface ChosenVideo {
  name: string;
  sizeBytes: number;
  /** Object URL for the local preview - never leaves the browser. */
  previewUrl: string;
  /** Base64 payload (data-URL body) sent to our own endpoint. */
  base64: string;
  /** Filled in once the preview element reports metadata. */
  durationSeconds: number | null;
}

/** What the panel shows about the last request. */
interface Failure {
  message: string;
  kind: "quota" | "unsupported" | "generic";
}

interface AnalysisSuccess {
  analysis: string;
}

/**
 * Calls our own analysis endpoint. The API key stays on the server; this
 * file only knows the URL, exactly like the chat and thumbnail callers.
 */
async function requestVideoAnalysis(
  video: ChosenVideo,
  focus: string[],
  externalSignal?: AbortSignal,
): Promise<AnalysisSuccess> {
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
    response = await fetch("/api/video-analyze", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: controller.signal,
      body: JSON.stringify({
        fileName: video.name,
        mimeType: `video/${video.name.toLowerCase().endsWith(".webm") ? "webm" : "mp4"}`,
        video: video.base64,
        focus,
      }),
    });
  } catch (error) {
    if (wasCancelled) {
      throw new ChatCancelledError("Analysis stopped.");
    }

    if (error instanceof DOMException && error.name === "AbortError") {
      throw new ChatApiError("Analysis took too long. Try a shorter clip.");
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

    const message =
      typeof errorBody.error === "string" && errorBody.error.length > 0
        ? errorBody.error
        : `Supreme AI could not analyse the video (status ${response.status}).`;

    if (errorBody.code === "video-quota") throw new VideoApiError(message, "quota");
    if (errorBody.code === "video-unsupported") throw new VideoApiError(message, "unsupported");

    throw new VideoApiError(message);
  }

  const successBody = (body ?? {}) as { analysis?: unknown };

  if (typeof successBody.analysis !== "string" || successBody.analysis.trim().length === 0) {
    throw new ChatApiError("The server returned an empty analysis.");
  }

  return { analysis: successBody.analysis };
}

function formatSize(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();

    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const comma = result.indexOf(",");

      if (!result.startsWith("data:") || comma === -1) {
        reject(new Error("unreadable"));
        return;
      }

      resolve(result.slice(comma + 1));
    };

    reader.onerror = () => reject(new Error("unreadable"));
    reader.readAsDataURL(file);
  });
}

/**
 * The working Video Analyzer, reached from its card in Creator Studio.
 *
 * Every analysis comes from a real request to POST /api/video-analyze: the
 * server holds the key, applies origin checks and rate limits, and returns
 * analysis text or an honest error. If the account is rate-limited or the
 * file cannot be processed, the tool says exactly that - it never writes a
 * stand-in analysis.
 */
export function VideoAnalyzer({ onBack }: { onBack: () => void }) {
  const [video, setVideo] = useState<ChosenVideo | null>(null);
  const [focusIds, setFocusIds] = useState<string[]>([...DEFAULT_FOCUS_IDS]);
  const [analysis, setAnalysis] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const previewRef = useRef<HTMLVideoElement | null>(null);
  /** The live object URL, tracked separately so unmount can release it. */
  const previewUrlRef = useRef<string | null>(null);

  // Cancel any in-flight request and release the preview URL when leaving.
  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      if (previewUrlRef.current) URL.revokeObjectURL(previewUrlRef.current);
    };
  }, []);

  const canAnalyse = video !== null && focusIds.length > 0 && !busy;

  function toggleFocus(id: string) {
    setFocusIds((current) =>
      current.includes(id) ? current.filter((item) => item !== id) : [...current, id],
    );
  }

  /** Drops the current video (and its object URL) without touching the result area. */
  function dropVideo() {
    if (previewUrlRef.current) {
      URL.revokeObjectURL(previewUrlRef.current);
      previewUrlRef.current = null;
    }
    setVideo(null);
    setAnalysis(null);
  }

  function clearVideo() {
    dropVideo();
    setFailure(null);
  }

  async function handleFileChosen(file: File) {
    const check = validateVideoFile({ name: file.name, type: file.type, size: file.size });

    if (!check.ok) {
      setFailure({ message: check.error, kind: "generic" });
      return;
    }

    try {
      const base64 = await readFileAsBase64(file);

      if (previewUrlRef.current) URL.revokeObjectURL(previewUrlRef.current);
      previewUrlRef.current = URL.createObjectURL(file);

      setVideo({
        name: file.name,
        sizeBytes: file.size,
        previewUrl: previewUrlRef.current,
        base64,
        durationSeconds: null,
      });
      setAnalysis(null);
      setFailure(null);
    } catch {
      setFailure({
        message: "That file could not be read. Try choosing it again.",
        kind: "generic",
      });
    }
  }

  /** Duration guard, fed by the preview element once metadata is known. */
  function handlePreviewMetadata() {
    const element = previewRef.current;
    if (!element || !Number.isFinite(element.duration)) return;

    if (element.duration > MAX_VIDEO_SECONDS) {
      // Drop the video but KEEP this failure visible (plain clear would wipe it).
      dropVideo();
      setFailure({
        message: `Videos must be ${Math.floor(MAX_VIDEO_SECONDS / 60)} minutes or shorter. This clip is ${secondsToTimestamp(element.duration)}.`,
        kind: "generic",
      });
      return;
    }

    setVideo((current) =>
      current ? { ...current, durationSeconds: element.duration } : current,
    );
  }

  /** Runs one request. The result is committed only after it actually arrives. */
  async function run() {
    if (!video || focusIds.length === 0) return;

    const controller = new AbortController();
    abortRef.current = controller;

    setBusy(true);
    setFailure(null);

    try {
      const next = await requestVideoAnalysis(video, focusIds, controller.signal);
      setAnalysis(next.analysis);
    } catch (caught) {
      // A cancelled request is a normal outcome: keep whatever is on screen.
      if (!(caught instanceof ChatCancelledError)) {
        setFailure(
          caught instanceof VideoApiError
            ? { message: caught.message, kind: caught.kind }
            : caught instanceof ChatApiError
              ? { message: caught.message, kind: "generic" }
              : {
                  message: "Something went wrong while analysing your video. Please try again.",
                  kind: "generic",
                },
        );
      }
    } finally {
      abortRef.current = null;
      setBusy(false);
    }
  }

  function handleCancel() {
    abortRef.current?.abort();
  }

  return (
    <div className="animate-fade mx-auto w-full max-w-3xl px-4 py-9 sm:px-8 sm:py-12">
      <div className="flex items-start gap-4">
        <span className="silver-chip flex size-12 shrink-0 items-center justify-center rounded-2xl">
          <ChartIcon width={22} height={22} strokeWidth={1.8} />
        </span>

        <div className="min-w-0">
          <p className="text-[11px] font-medium tracking-[0.2em] text-muted uppercase">
            Creator Studio
          </p>
          <h1 className="mt-1 text-2xl font-semibold tracking-tight text-ink sm:text-3xl">
            Video Analyzer
          </h1>
          <p className="mt-2 text-sm leading-relaxed text-muted">
            Upload a short clip, pick what to focus on, and get a real analysis with timestamps,
            spoken-content insights and improvement suggestions.
          </p>
        </div>
      </div>

      {/* Honest disclosure: the footage leaves this machine. */}
      <div className="mt-5 flex gap-3 rounded-xl border border-line bg-elevated/60 px-4 py-3">
        <InfoIcon width={16} height={16} className="mt-0.5 shrink-0 text-muted" />
        <p className="text-[12.5px] leading-relaxed text-muted">
          Uploaded videos are sent to the connected AI service for analysis - only use footage you
          have the right to share. MP4 or WebM, up to {Math.floor(MAX_VIDEO_BYTES / (1024 * 1024))}{" "}
          MB and {Math.floor(MAX_VIDEO_SECONDS / 60)} minutes. Files the service cannot process are
          reported plainly; no analysis is ever invented.
        </p>
      </div>

      {/* --- Choose and preview ------------------------------------------ */}

      <section className="mt-6 rounded-2xl border border-line bg-surface p-5 sm:p-6">
        <div className="flex flex-wrap items-center gap-3">
          <label className="cursor-pointer rounded-xl border border-line bg-elevated px-4 py-2 text-sm font-medium text-ink transition-colors hover:border-line-strong">
            Choose video
            <input
              type="file"
              accept={FILE_INPUT_ACCEPT}
              aria-label="Choose a video file"
              className="hidden"
              onChange={(event) => {
                const file = event.target.files?.[0];
                if (file) void handleFileChosen(file);
                event.target.value = "";
              }}
            />
          </label>

          {video !== null && (
            <button
              type="button"
              onClick={clearVideo}
              disabled={busy}
              className="rounded-xl border border-line bg-surface px-4 py-2 text-sm font-medium text-ink transition-colors hover:border-line-strong disabled:cursor-not-allowed disabled:opacity-50"
            >
              Clear
            </button>
          )}
        </div>

        {video !== null ? (
          <div className="mt-4">
            <video
              ref={previewRef}
              src={video.previewUrl}
              controls
              preload="metadata"
              onLoadedMetadata={handlePreviewMetadata}
              aria-label="Preview of the chosen video"
              className="aspect-video w-full rounded-xl border border-line bg-black/90"
            />
            <p className="mt-2 text-[12px] text-muted">
              {video.name} - {formatSize(video.sizeBytes)}
              {video.durationSeconds !== null
                ? ` - ${secondsToTimestamp(video.durationSeconds)} long`
                : ""}
            </p>
          </div>
        ) : (
          <p className="mt-4 rounded-xl border border-dashed border-line bg-elevated/40 px-4 py-6 text-center text-[13px] leading-relaxed text-muted">
            No video chosen yet. Pick an MP4 or WebM clip to get started.
          </p>
        )}
      </section>

      {/* --- Focus -------------------------------------------------------- */}

      <section className="mt-6 rounded-2xl border border-line bg-surface p-5 sm:p-6">
        <h2 className="text-sm font-semibold text-ink">What should the analysis cover?</h2>

        <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2">
          {ANALYSIS_FOCUS.map((focus) => (
            <label
              key={focus.id}
              className="flex cursor-pointer items-center gap-2.5 rounded-lg border border-line bg-elevated/40 px-3 py-2.5 text-[13px] text-ink transition-colors hover:border-line-strong"
            >
              <input
                type="checkbox"
                checked={focusIds.includes(focus.id)}
                onChange={() => toggleFocus(focus.id)}
                aria-label={focus.label}
                className="size-4 shrink-0 accent-[var(--color-accent)]"
              />
              {focus.label}
            </label>
          ))}
        </div>

        {focusIds.length === 0 && (
          <p className="mt-2 text-[12px] text-amber-400">
            Select at least one analysis type.
          </p>
        )}

        <div className="mt-5 flex flex-col gap-2 sm:flex-row sm:items-center">
          <button
            type="button"
            onClick={() => void run()}
            disabled={!canAnalyse}
            className="flex w-full items-center justify-center gap-2 rounded-xl bg-accent px-5 py-2.5 text-sm font-medium text-white shadow-md shadow-accent/25 transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50 sm:w-auto"
          >
            <SparkIcon width={16} height={16} />
            Analyze Video
          </button>

          {busy && (
            <button
              type="button"
              onClick={handleCancel}
              className="w-full rounded-xl border border-line bg-elevated px-5 py-2.5 text-sm font-medium text-ink transition-colors hover:border-line-strong sm:w-auto"
            >
              Stop
            </button>
          )}
        </div>
      </section>

      {/* --- Result ------------------------------------------------------- */}

      <section className="mt-6 rounded-2xl border border-line bg-surface p-5 sm:p-6">
        <div className="flex items-center gap-2">
          <InfoIcon width={16} height={16} className="shrink-0 text-muted" />
          <h2 className="text-sm font-semibold text-ink">Analysis</h2>
        </div>

        {failure !== null && (
          <div
            role="alert"
            className={cn(
              "mt-4 rounded-xl border px-4 py-3",
              failure.kind === "quota"
                ? "border-amber-500/40 bg-amber-500/10"
                : "border-red-500/30 bg-red-500/10",
            )}
          >
            <p
              className={cn(
                "text-[13px] leading-relaxed",
                failure.kind === "quota" ? "text-amber-300" : "text-red-400",
              )}
            >
              {failure.message}
            </p>
            <button
              type="button"
              onClick={() => void run()}
              disabled={busy || !canAnalyse}
              className={cn(
                "mt-2.5 rounded-lg border px-3 py-1.5 text-[12px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50",
                failure.kind === "quota"
                  ? "border-amber-500/40 text-amber-200 hover:bg-amber-500/15"
                  : "border-red-500/40 text-red-300 hover:bg-red-500/15",
              )}
            >
              Try again
            </button>
          </div>
        )}

        {busy && (
          <div
            role="status"
            aria-label="Reading your video and writing the analysis"
            className="mt-4 rounded-xl border border-line bg-elevated/60 px-4 py-3"
          >
            <div className="flex items-center gap-3">
              <span className="flex items-center gap-1.5" aria-hidden="true">
                {[0, 1, 2].map((index) => (
                  <span
                    key={index}
                    className="typing-dot size-1.5 rounded-full"
                    style={{ animationDelay: `${index * 200}ms` }}
                  />
                ))}
              </span>
              <span className="text-[13px] text-muted">
                Reading your video and writing the analysis... this can take up to a minute.
              </span>
            </div>

            {/* Honest indeterminate progress: real movement, no fake percentage. */}
            <div
              aria-hidden="true"
              className="mt-3 h-1 w-full overflow-hidden rounded-full bg-elevated"
            >
              <div className="h-full w-1/3 animate-pulse rounded-full bg-accent/70" />
            </div>
          </div>
        )}

        {!busy && analysis === null && failure === null && (
          <p className="mt-4 rounded-xl border border-dashed border-line bg-elevated/40 px-4 py-6 text-center text-[13px] leading-relaxed text-muted">
            {video === null
              ? "Nothing here yet. Choose a video and press Analyze Video."
              : "Ready. Press Analyze Video to get a real analysis of this clip."}
          </p>
        )}

        {analysis !== null && (
          <div className="mt-4">
            <article className="max-h-[28rem] overflow-y-auto rounded-xl border border-line bg-elevated/40 px-4 py-3">
              <p className="text-[13px] leading-relaxed whitespace-pre-wrap text-ink">{analysis}</p>
            </article>
            <p className="mt-2 text-[11px] text-muted">
              Written from your uploaded video by the connected analysis service.
            </p>
          </div>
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
