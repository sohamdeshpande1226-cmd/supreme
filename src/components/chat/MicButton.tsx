"use client";

import { MicIcon, StopIcon } from "@/components/icons";
import { cn } from "@/lib/utils";

interface MicButtonProps {
  isListening: boolean;
  isSupported: boolean;
  isInsecure: boolean;
  disabled: boolean;
  error: string | null;
  onToggle: () => void;
}

/** Microphone toggle that lives inside the composer input row. */
export function MicButton({
  isListening,
  isSupported,
  isInsecure,
  disabled,
  error,
  onToggle,
}: MicButtonProps) {
  let hint = "Speak your message";
  if (!isSupported) hint = "Voice input is not supported in this browser";
  else if (isInsecure) hint = "Voice input needs a secure (https) connection";
  else if (isListening) hint = "Stop recording";
  else if (error) hint = error;

  const blocked = disabled || !isSupported || isInsecure;

  return (
    <button
      type="button"
      onClick={onToggle}
      disabled={blocked}
      aria-label={isListening ? "Stop recording" : "Start voice input"}
      aria-pressed={isListening}
      title={hint}
      className={cn(
        "relative flex size-8 shrink-0 items-center justify-center rounded-full transition-all sm:size-9",
        blocked
          ? "cursor-not-allowed text-muted/40"
          : isListening
            ? "bg-red-500/15 text-red-400 hover:bg-red-500/25"
            : "text-muted hover:bg-elevated hover:text-ink active:scale-95",
      )}
    >
      {isListening ? <StopIcon width={16} height={16} /> : <MicIcon width={17} height={17} />}

      {/* Pulsing ring makes the recording state obvious at a glance. */}
      {isListening && (
        <span
          aria-hidden="true"
          className="absolute inset-0 animate-ping rounded-full border border-red-400/50"
        />
      )}
    </button>
  );
}