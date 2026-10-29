"use client";

import { useEffect, useRef, useState } from "react";
import {
  ArrowLeftIcon,
  CheckIcon,
  CopyIcon,
  DocumentIcon,
  DownloadIcon,
  InfoIcon,
  RefreshIcon,
  SparkIcon,
} from "@/components/icons";
import { ChatApiError, ChatCancelledError, requestAssistantReply } from "@/lib/chat/api";
import type { ChatMessage } from "@/lib/chat/types";
import { cn } from "@/lib/utils";
import {
  CONTENT_LANGUAGES,
  CONTENT_TYPES,
  DEFAULT_OPTIONS,
  LENGTHS,
  MAX_CONTENT_LENGTH,
  MAX_TOPIC_LENGTH,
  TONES,
  buildGenerateRequest,
  buildImproveRequest,
  buildRegenerateRequest,
  contentFileName,
  copyText,
  type WriterOptions,
} from "./contentWriterLogic";

interface ContentWriterProps {
  /** Model chosen in the header. The server re-checks it against its allowlist. */
  model?: string;
  onBack: () => void;
}

type Mode = "generate" | "improve";

/** Which request is in flight, so loading copy and Retry both know the intent. */
type BusyKind = "generate" | "improve" | "regenerate";

/** Short-lived confirmation shown next to the result actions. */
type Feedback = "copied" | "downloaded" | "copy-failed" | "download-failed";

const FEEDBACK_COPY: Record<Feedback, string> = {
  copied: "Copied!",
  downloaded: "Downloaded as a .txt file.",
  "copy-failed":
    "Copy failed - your browser blocked clipboard access. Select the content and copy it manually.",
  "download-failed": "Download failed - use Copy instead.",
};

const BUSY_COPY: Record<BusyKind, string> = {
  generate: "Writing your content...",
  improve: "Improving your content...",
  regenerate: "Writing a different version...",
};

const FEEDBACK_MS = 2_400;

/**
 * Legacy synchronous copy, used when the Clipboard API is unavailable or was
 * rejected.
 *
 * This is what makes Copy work on the app's LAN URL: a plain-IP http://
 * origin is not a secure context, so `navigator.clipboard` simply does not
 * exist there and the modern path would fail every single time.
 *
 * The field is kept in the layout because iOS refuses to copy from an
 * element it cannot select - it is just moved off-screen and made clear.
 */
function legacyCopy(text: string): boolean {
  const field = document.createElement("textarea");

  field.value = text;
  field.setAttribute("readonly", "");
  field.setAttribute("aria-hidden", "true");
  field.style.position = "fixed";
  field.style.top = "0";
  field.style.left = "0";
  field.style.width = "1px";
  field.style.height = "1px";
  field.style.padding = "0";
  field.style.border = "0";
  field.style.opacity = "0";

  document.body.appendChild(field);

  field.focus();
  field.select();
  // iOS ignores select() on its own and needs an explicit range.
  field.setSelectionRange(0, text.length);

  try {
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    field.remove();
  }
}

/**
 * The working AI Content Writer, reached from its card in Creator Studio.
 *
 * Every result comes from the real backend: the briefs are sent to the same
 * /api/chat endpoint the chat uses, so the API key stays on the server and
 * rate limiting, origin checks and payload caps apply unchanged. Nothing here
 * fabricates output - if the request fails, the previous result stays on
 * screen and an error with a Retry button is shown instead.
 */
export function ContentWriter({ model, onBack }: ContentWriterProps) {
  const [mode, setMode] = useState<Mode>("generate");
  const [options, setOptions] = useState<WriterOptions>(DEFAULT_OPTIONS);
  const [topic, setTopic] = useState("");
  const [source, setSource] = useState("");

  const [output, setOutput] = useState<string | null>(null);
  /** The request that produced `output`, kept so Regenerate can extend it. */
  const [history, setHistory] = useState<ChatMessage[]>([]);

  const [busy, setBusy] = useState<BusyKind | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [lastAction, setLastAction] = useState<BusyKind | null>(null);
  const [feedback, setFeedback] = useState<Feedback | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const feedbackTimerRef = useRef<number | null>(null);

  // Cancel any in-flight request or pending feedback when the tool is left.
  useEffect(() => {
    return () => {
      if (feedbackTimerRef.current !== null) window.clearTimeout(feedbackTimerRef.current);
      abortRef.current?.abort();
    };
  }, []);

  const trimmedTopic = topic.trim();
  const trimmedSource = source.trim();

  const canGenerate = trimmedTopic.length > 0 && busy === null;
  const canImprove = trimmedSource.length > 0 && busy === null;
  const canRegenerate = output !== null && history.length > 0 && busy === null;

  function setOption<K extends keyof WriterOptions>(key: K, value: WriterOptions[K]) {
    setOptions((current) => ({ ...current, [key]: value }));
  }

  function showFeedback(kind: Feedback) {
    setFeedback(kind);

    if (feedbackTimerRef.current !== null) window.clearTimeout(feedbackTimerRef.current);

    feedbackTimerRef.current = window.setTimeout(() => {
      setFeedback(null);
      feedbackTimerRef.current = null;
    }, FEEDBACK_MS);
  }

  /** Runs one request. The result is committed only after it actually arrives. */
  async function run(kind: BusyKind, messages: ChatMessage[]) {
    const controller = new AbortController();
    abortRef.current = controller;

    setBusy(kind);
    setError(null);
    setFeedback(null);
    setLastAction(kind);

    try {
      const { reply } = await requestAssistantReply(messages, null, model, controller.signal);

      setOutput(reply.content);
      setHistory(messages);
    } catch (caught) {
      // A cancelled request is a normal outcome: keep whatever is on screen.
      if (!(caught instanceof ChatCancelledError)) {
        setError(
          caught instanceof ChatApiError
            ? caught.message
            : "Something went wrong while creating your content. Please try again.",
        );
      }
    } finally {
      abortRef.current = null;
      setBusy(null);
    }
  }

  function handleGenerate() {
    if (!canGenerate) return;
    void run("generate", buildGenerateRequest(options, trimmedTopic));
  }

  function handleImprove() {
    if (!canImprove) return;
    void run("improve", buildImproveRequest(options, trimmedSource));
  }

  function handleRegenerate() {
    if (!canRegenerate || output === null) return;
    void run("regenerate", buildRegenerateRequest(options, history, output));
  }

  /** Retries the action that produced the visible error, with the same inputs. */
  function handleRetry() {
    if (busy || lastAction === null) return;

    if (lastAction === "regenerate") handleRegenerate();
    else if (lastAction === "improve") handleImprove();
    else handleGenerate();
  }

  function handleCancel() {
    abortRef.current?.abort();
  }

  async function handleCopy() {
    if (output === null) return;

    // The FULL generated content is handed over - Clipboard API first,
    // legacy copy as the fallback, and the button reports only what
    // actually happened.
    const outcome = await copyText(output, {
      writeText: navigator.clipboard?.writeText?.bind(navigator.clipboard),
      execCopy: legacyCopy,
    });

    showFeedback(outcome === "copied" ? "copied" : "copy-failed");
  }

  function handleDownload() {
    if (output === null) return;

    try {
      const blob = new Blob([output], { type: "text/plain;charset=utf-8" });
      const url = URL.createObjectURL(blob);

      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = contentFileName();
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();

      // Revoked after the click has had time to start the download.
      window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
      showFeedback("downloaded");
    } catch {
      showFeedback("download-failed");
    }
  }

  const isGenerateMode = mode === "generate";

  return (
    <div className="animate-fade mx-auto w-full max-w-3xl px-4 py-9 sm:px-8 sm:py-12">
      <div className="flex items-start gap-4">
        <span className="silver-chip flex size-12 shrink-0 items-center justify-center rounded-2xl">
          <DocumentIcon width={22} height={22} strokeWidth={1.8} />
        </span>

        <div className="min-w-0">
          <p className="text-[11px] font-medium tracking-[0.2em] text-muted uppercase">
            Creator Studio
          </p>
          <h1 className="mt-1 text-2xl font-semibold tracking-tight text-ink sm:text-3xl">
            AI Content Writer
          </h1>
          <p className="mt-2 text-sm leading-relaxed text-muted">
            Write scripts, captions, blogs and posts with AI, then copy or download the result.
          </p>
        </div>
      </div>

      {/* --- Form ------------------------------------------------------- */}

      <section className="mt-8 rounded-2xl border border-line bg-surface p-5 sm:p-6">
        <div className="flex gap-1 rounded-xl border border-line bg-elevated/40 p-1">
          <button
            type="button"
            aria-pressed={isGenerateMode}
            disabled={busy !== null}
            onClick={() => setMode("generate")}
            className={cn(
              "flex-1 rounded-lg px-3 py-2 text-sm font-medium transition-colors",
              isGenerateMode
                ? "bg-surface text-ink shadow-sm"
                : "text-muted hover:text-ink",
              busy !== null && "cursor-not-allowed opacity-60",
            )}
          >
            Generate
          </button>
          <button
            type="button"
            aria-pressed={!isGenerateMode}
            disabled={busy !== null}
            onClick={() => setMode("improve")}
            className={cn(
              "flex-1 rounded-lg px-3 py-2 text-sm font-medium transition-colors",
              !isGenerateMode
                ? "bg-surface text-ink shadow-sm"
                : "text-muted hover:text-ink",
              busy !== null && "cursor-not-allowed opacity-60",
            )}
          >
            Improve
          </button>
        </div>

        <label className="mt-5 block">
          <span className="block text-sm text-ink">
            {isGenerateMode ? "Topic or prompt" : "Content to improve"}
          </span>
          <textarea
            value={isGenerateMode ? topic : source}
            onChange={(event) =>
              isGenerateMode ? setTopic(event.target.value) : setSource(event.target.value)
            }
            maxLength={isGenerateMode ? MAX_TOPIC_LENGTH : MAX_CONTENT_LENGTH}
            rows={3}
            placeholder={
              isGenerateMode
                ? "e.g. 5 easy breakfast recipes for busy college students"
                : "Paste the caption, script or post you want improved..."
            }
            aria-label={isGenerateMode ? "Topic or prompt" : "Content to improve"}
            className="mt-1.5 max-h-48 w-full resize-y rounded-lg border border-line bg-elevated/40 px-3 py-2 text-sm leading-relaxed text-ink outline-none transition-colors placeholder:text-muted focus:border-accent/50"
          />
          <span className="mt-1 block text-right text-[11px] text-muted">
            {isGenerateMode ? topic.length : source.length}/
            {isGenerateMode ? MAX_TOPIC_LENGTH : MAX_CONTENT_LENGTH}
          </span>
        </label>

        <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2">
          <label className="block">
            <span className="block text-sm text-ink">Content type</span>
            <select
              value={options.contentType}
              onChange={(event) => setOption("contentType", event.target.value)}
              className="mt-1.5 w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm text-ink outline-none transition-colors focus:border-accent/50"
            >
              {CONTENT_TYPES.map((option) => (
                <option key={option.id} value={option.id}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>

          <label className="block">
            <span className="block text-sm text-ink">Tone</span>
            <select
              value={options.tone}
              onChange={(event) => setOption("tone", event.target.value)}
              className="mt-1.5 w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm text-ink outline-none transition-colors focus:border-accent/50"
            >
              {TONES.map((option) => (
                <option key={option.id} value={option.id}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>

          <label className="block">
            <span className="block text-sm text-ink">Language</span>
            <select
              value={options.language}
              onChange={(event) => setOption("language", event.target.value)}
              className="mt-1.5 w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm text-ink outline-none transition-colors focus:border-accent/50"
            >
              {CONTENT_LANGUAGES.map((option) => (
                <option key={option.id} value={option.id}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>

          <label className="block">
            <span className="block text-sm text-ink">Length</span>
            <select
              value={options.length}
              onChange={(event) => setOption("length", event.target.value)}
              className="mt-1.5 w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm text-ink outline-none transition-colors focus:border-accent/50"
            >
              {LENGTHS.map((option) => (
                <option key={option.id} value={option.id}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
        </div>

        <div className="mt-5 flex flex-col gap-2 sm:flex-row sm:items-center">
          <button
            type="button"
            onClick={isGenerateMode ? handleGenerate : handleImprove}
            disabled={isGenerateMode ? !canGenerate : !canImprove}
            className="flex w-full items-center justify-center gap-2 rounded-xl bg-accent px-5 py-2.5 text-sm font-medium text-white shadow-md shadow-accent/25 transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50 sm:w-auto"
          >
            <SparkIcon width={16} height={16} />
            {isGenerateMode ? "Generate Content" : "Improve Content"}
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

        {!isGenerateMode && (
          <p className="mt-3 text-[12px] leading-relaxed text-muted">
            Improving keeps your meaning and facts - it rewrites clarity, flow and structure only.
          </p>
        )}
      </section>

      {/* --- Result ----------------------------------------------------- */}

      <section className="mt-6 rounded-2xl border border-line bg-surface p-5 sm:p-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <InfoIcon width={16} height={16} className="shrink-0 text-muted" />
            <h2 className="text-sm font-semibold text-ink">Result</h2>
          </div>

          {output !== null && (
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={handleCopy}
                disabled={busy !== null}
                aria-label={feedback === "copied" ? "Copied" : "Copy content"}
                className="flex items-center gap-1.5 rounded-lg border border-line bg-elevated px-2.5 py-1.5 text-[12px] font-medium text-ink transition-colors hover:border-line-strong disabled:cursor-not-allowed disabled:opacity-50"
              >
                {feedback === "copied" ? (
                  <CheckIcon width={14} height={14} />
                ) : (
                  <CopyIcon width={14} height={14} />
                )}
                {feedback === "copied" ? "Copied" : "Copy"}
              </button>

              <button
                type="button"
                onClick={handleDownload}
                disabled={busy !== null}
                aria-label="Download content as a text file"
                className="flex items-center gap-1.5 rounded-lg border border-line bg-elevated px-2.5 py-1.5 text-[12px] font-medium text-ink transition-colors hover:border-line-strong disabled:cursor-not-allowed disabled:opacity-50"
              >
                <DownloadIcon width={14} height={14} />
                Download
              </button>

              <button
                type="button"
                onClick={handleRegenerate}
                disabled={!canRegenerate}
                aria-label="Generate a different version"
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
              feedback === "copied" || feedback === "downloaded"
                ? "text-accent"
                : "text-red-400",
            )}
          >
            {FEEDBACK_COPY[feedback]}
          </p>
        )}

        {error !== null && (
          <div
            role="alert"
            className="mt-4 rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-3"
          >
            <p className="text-[13px] leading-relaxed text-red-400">{error}</p>
            <button
              type="button"
              onClick={handleRetry}
              disabled={busy !== null}
              className="mt-2.5 rounded-lg border border-red-500/40 px-3 py-1.5 text-[12px] font-medium text-red-300 transition-colors hover:bg-red-500/15 disabled:cursor-not-allowed disabled:opacity-50"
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

        {output !== null ? (
          <div className="mt-4 max-h-[26rem] overflow-y-auto rounded-xl border border-line bg-elevated/50 px-4 py-3">
            <p className="whitespace-pre-wrap break-words text-sm leading-relaxed text-ink">
              {output}
            </p>
          </div>
        ) : (
          busy === null &&
          error === null && (
            <p className="mt-4 rounded-xl border border-dashed border-line bg-elevated/40 px-4 py-6 text-center text-[13px] leading-relaxed text-muted">
              Nothing here yet. Fill in the details above and press{" "}
              {isGenerateMode ? "Generate Content" : "Improve Content"}.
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
