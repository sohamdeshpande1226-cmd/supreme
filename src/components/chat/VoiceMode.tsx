"use client";

import { useEffect, useRef } from "react";
import { CloseIcon, MicIcon, SpeakerIcon, SpeakerOffIcon, StopIcon } from "@/components/icons";
import { cn } from "@/lib/utils";

export type VoiceModeState = "idle" | "listening" | "processing" | "speaking" | "error";

interface VoiceModeProps {
  isOpen: boolean;
  state: VoiceModeState;
  error: string | null;
  transcript: string;
  replyText: string;
  isSpeechInputSupported: boolean;
  isSpeechOutputSupported: boolean;
  isInsecure: boolean;
  /** True while hands-free listening is switched on. */
  handsFree: boolean;
  /** True while replies are read out automatically. */
  autoSpeak: boolean;
  /** Set when the device cannot read the reply aloud in its language. */
  unavailableReason: string | null;
  onToggleListening: () => void;
  onStopSpeaking: () => void;
  onSpeakReply: () => void;
  onToggleHandsFree: () => void;
  onToggleAutoSpeak: () => void;
  onClose: () => void;
  onSend: () => void;
}

const STATE_COPY: Record<VoiceModeState, { title: string; hint: string }> = {
  idle: {
    title: "Voice mode",
    hint: "Tap the microphone to start talking. Your reply is read back to you.",
  },
  listening: {
    title: "Listening",
    hint: "Speak naturally. Pause whenever you like.",
  },
  processing: {
    title: "Thinking",
    hint: "Supreme AI is working on your message.",
  },
  speaking: {
    title: "Speaking",
    hint: "Tap stop or the microphone to interrupt.",
  },
  error: {
    title: "Voice unavailable",
    hint: "Check the message below.",
  },
};

/** Animated bars that react to the current voice state. */
function Waveform({ active, speaking }: { active: boolean; speaking: boolean }) {
  const bars = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];

  return (
    <div className="flex h-14 items-center gap-1" aria-hidden="true">
      {bars.map((index) => (
        <span
          key={index}
          className={cn(
            "w-1 rounded-full transition-colors",
            speaking ? "bg-accent" : active ? "bg-accent/70" : "bg-muted/50",
          )}
          style={{
            height: `${30 + Math.sin(index) * 10}%`,
            animationDelay: `${index * 80}ms`,
          }}
        >
          <span
            className={cn("block size-full rounded-full", active && "waveform-bar")}
            style={{ animationDelay: `${index * 80}ms` }}
          />
        </span>
      ))}
    </div>
  );
}

/** Small pill toggle used for hands-free and auto-speak. */
function ModeToggle({
  label,
  isOn,
  onClick,
  disabled,
}: {
  label: string;
  isOn: boolean;
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-pressed={isOn}
      className={cn(
        "rounded-full border px-3 py-1.5 text-[12px] font-medium transition-colors",
        disabled
          ? "cursor-not-allowed border-line text-muted/40"
          : isOn
            ? "border-accent/50 bg-accent/15 text-accent"
            : "border-line bg-elevated text-muted hover:text-ink",
      )}
    >
      {label}
    </button>
  );
}

export function VoiceMode({
  isOpen,
  state,
  error,
  transcript,
  replyText,
  isSpeechInputSupported,
  isSpeechOutputSupported,
  isInsecure,
  handsFree,
  autoSpeak,
  unavailableReason,
  onToggleListening,
  onStopSpeaking,
  onSpeakReply,
  onToggleHandsFree,
  onToggleAutoSpeak,
  onClose,
  onSend,
}: VoiceModeProps) {
  const dialogRef = useRef<HTMLDivElement>(null);

  // Move focus into the dialog when it opens, so keyboard and screen-reader
  // users land inside it - the same pattern SettingsPanel and CreatorStudio
  // already use. Hooks stay above the early return to keep hook order stable.
  useEffect(() => {
    if (!isOpen) return;
    dialogRef.current?.focus();
  }, [isOpen]);

  if (!isOpen) return null;

  const copy = STATE_COPY[state];
  const isListening = state === "listening";
  const isSpeaking = state === "speaking";
  const isBusy = isListening || state === "processing" || isSpeaking;

  // The single primary control: interrupt while speaking, otherwise mic.
  const inputBlocked = !isSpeechInputSupported || isInsecure || state === "processing";

  let micTitle = "Tap to start talking";
  if (isInsecure) micTitle = "Voice input needs a secure (https) connection";
  else if (!isSpeechInputSupported) micTitle = "Voice input is not supported in this browser";
  else if (isListening) micTitle = "Stop listening";
  else if (isSpeaking) micTitle = "Interrupt the reply";

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center sm:items-center">
      <div
        onClick={onClose}
        aria-hidden="true"
        className="absolute inset-0 bg-black/65 backdrop-blur-sm"
      />

      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="Voice mode"
        tabIndex={-1}
        onKeyDown={(event) => {
          if (event.key === "Escape") onClose();
        }}
        className="animate-rise relative w-full max-w-md rounded-t-3xl border border-line bg-surface p-6 pb-[max(1.5rem,env(safe-area-inset-bottom))] shadow-2xl outline-none sm:rounded-3xl"
      >
        <div className="flex items-start justify-between">
          <div>
            <h2 className="text-sm font-semibold text-ink">{copy.title}</h2>
            <p className="mt-0.5 text-[12px] text-muted">{copy.hint}</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Exit voice mode"
            className="rounded-lg p-1.5 text-muted transition-colors hover:bg-elevated hover:text-ink"
          >
            <CloseIcon />
          </button>
        </div>

        <div className="mt-5 flex flex-col items-center gap-4">
          <Waveform active={isBusy} speaking={isSpeaking} />

          {transcript ? (
            <p className="max-h-28 w-full overflow-y-auto rounded-xl border border-line bg-elevated/60 px-3 py-2 text-center text-[13px] text-ink">
              {transcript}
            </p>
          ) : (
            <p className="text-[12px] text-muted">
              Nothing said yet. Speak when the waveform moves.
            </p>
          )}

          {/* Errors are always visible, including on phones with no hover. */}
          {error && (
            <p
              role="alert"
              className="w-full rounded-xl border border-red-500/30 bg-red-500/10 px-3 py-2 text-center text-[12px] leading-relaxed text-red-400"
            >
              {error}
            </p>
          )}

          {unavailableReason && (
            <p
              role="status"
              className="w-full rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-center text-[12px] leading-relaxed text-amber-300"
            >
              {unavailableReason}
            </p>
          )}
        </div>

        <div className="mt-6 flex items-center justify-center gap-3">
          {/* Primary control */}
          <button
            type="button"
            onClick={isSpeaking ? onStopSpeaking : onToggleListening}
            disabled={inputBlocked && !isSpeaking}
            aria-label={isSpeaking ? "Interrupt the reply" : isListening ? "Stop listening" : "Start talking"}
            title={micTitle}
            className={cn(
              "flex size-16 items-center justify-center rounded-full transition-all",
              isSpeaking
                ? "bg-elevated text-ink ring-2 ring-accent/50 hover:bg-line active:scale-95"
                : inputBlocked
                  ? "cursor-not-allowed bg-elevated text-muted/40"
                  : isListening
                    ? "bg-red-500/20 text-red-400 hover:bg-red-500/30 active:scale-95"
                    : "bg-accent text-white shadow-lg shadow-accent/25 hover:opacity-90 active:scale-95",
            )}
          >
            {isSpeaking ? (
              <SpeakerOffIcon width={24} height={24} />
            ) : isListening ? (
              <StopIcon width={22} height={22} />
            ) : (
              <MicIcon width={26} height={26} />
            )}
          </button>

          {/* Replay the last reply */}
          <button
            type="button"
            onClick={onSpeakReply}
            disabled={!isSpeechOutputSupported || !replyText.trim()}
            aria-label={isSpeaking ? "Stop speaking" : "Read the last reply again"}
            title={
              isSpeechOutputSupported
                ? "Read the last reply again"
                : "Speech output is not supported in this browser"
            }
            className={cn(
              "flex size-12 items-center justify-center rounded-full border transition-all",
              !isSpeechOutputSupported || !replyText.trim()
                ? "cursor-not-allowed border-line bg-elevated text-muted/40"
                : isSpeaking
                  ? "border-accent bg-accent/15 text-accent"
                  : "border-line bg-elevated text-muted hover:text-ink",
            )}
          >
            <SpeakerIcon width={20} height={20} />
          </button>
        </div>

        <div className="mt-5 flex items-center justify-center gap-2">
          <ModeToggle
            label="Hands-free"
            isOn={handsFree}
            onClick={onToggleHandsFree}
            disabled={!isSpeechInputSupported || isInsecure}
          />
          <ModeToggle
            label="Read replies aloud"
            isOn={autoSpeak}
            onClick={onToggleAutoSpeak}
            disabled={!isSpeechOutputSupported}
          />
        </div>

        {transcript && (
          <button
            type="button"
            onClick={onSend}
            disabled={state === "processing"}
            className="mt-4 w-full rounded-xl bg-accent px-4 py-2.5 text-sm font-medium text-white transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
          >
            Send message
          </button>
        )}

        <p className="mt-4 text-center text-[11px] leading-relaxed text-muted/90">
          Speech recognition runs in your browser and is sent to Google to be
          transcribed. Nothing is stored.
        </p>
      </div>
    </div>
  );
}