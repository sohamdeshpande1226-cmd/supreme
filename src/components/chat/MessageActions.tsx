"use client";

import { CheckIcon, CopyIcon, RefreshIcon, SpeakerOffIcon, SpeakerIcon } from "@/components/icons";
import { cn } from "@/lib/utils";

interface MessageActionsProps {
  text: string;
  /** Copy is available on every message. */
  copied: boolean;
  onCopy: () => void;
  speech: {
    isSupported: boolean;
    isSpeaking: boolean;
    onToggleSpeech: () => void;
  };
  /** Regenerate is only offered on the most recent AI reply. */
  onRegenerate?: () => void;
  isRegenerating?: boolean;
}

/** Row of small actions shown under a message. */
export function MessageActions({
  text,
  copied,
  onCopy,
  speech,
  onRegenerate,
  isRegenerating = false,
}: MessageActionsProps) {
  return (
    <div className="flex items-center gap-1">
      <button
        type="button"
        onClick={onCopy}
        aria-label={copied ? "Copied" : "Copy message"}
        title={copied ? "Copied" : "Copy"}
        className="rounded-lg p-1.5 text-muted transition-colors hover:bg-elevated hover:text-ink"
      >
        {copied ? <CheckIcon width={15} height={15} /> : <CopyIcon width={15} height={15} />}
      </button>

      {speech.isSupported && (
        <button
          type="button"
          onClick={speech.onToggleSpeech}
          aria-label={speech.isSpeaking ? "Stop reading aloud" : "Read aloud"}
          title={speech.isSpeaking ? "Stop" : "Listen"}
          aria-pressed={speech.isSpeaking}
          className={cn(
            "rounded-lg p-1.5 transition-colors hover:bg-elevated",
            speech.isSpeaking ? "text-accent" : "text-muted hover:text-ink",
          )}
        >
          {speech.isSpeaking ? (
            <SpeakerOffIcon width={15} height={15} />
          ) : (
            <SpeakerIcon width={15} height={15} />
          )}
        </button>
      )}

      {onRegenerate && (
        <button
          type="button"
          onClick={onRegenerate}
          disabled={isRegenerating}
          aria-label="Regenerate reply"
          title="Try again"
          className={cn(
            "rounded-lg p-1.5 transition-colors",
            isRegenerating
              ? "cursor-not-allowed text-muted/40"
              : "text-muted hover:bg-elevated hover:text-ink",
          )}
        >
          <RefreshIcon
            width={15}
            height={15}
            className={isRegenerating ? "animate-spin" : undefined}
          />
        </button>
      )}

      {/* Keeps the timestamp readable but visually quiet. */}
      <span className="sr-only">{text.length} characters</span>
    </div>
  );
}