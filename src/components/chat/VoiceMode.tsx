"use client";

import { CloseIcon, MicIcon, SpeakerIcon, StopIcon } from "@/components/icons";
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
  onClose: () => void;
  onStartListening: () => void;
  onStopListening: () => void;
  onSpeakReply: () => void;
  onStopSpeaking: () => void;
  onSend: () => void;
}

const STATE_COPY: Record<VoiceModeState, { title: string; hint: string }> = {
  idle: { title: "Voice mode", hint: "Speak, or listen to the latest reply." },
  listening: { title: "Listening", hint: "Speak now. Tap the square to stop." },
  processing: { title: "Thinking", hint: "Supreme AI is working on your message." },
  speaking: { title: "Speaking", hint: "Tap stop to silence the reply." },
  error: { title: "Voice unavailable", hint: "Check the message below." },
};

/** Animated bars that react to the current voice state. */
function Waveform({ active, speaking }: { active: boolean; speaking: boolean }) {
  const bars = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];

  return (
    <div className="flex h-10 items-center gap-1" aria-hidden="true">
      {bars.map((index) => (
        <span
          key={index}
          className={cn(
            "w-1 rounded-full transition-colors",
            speaking ? "bg-accent" : "bg-muted/50",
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

export function VoiceMode({
  isOpen,
  state,
  error,
  transcript,
  replyText,
  isSpeechInputSupported,
  isSpeechOutputSupported,
  onClose,
  onStartListening,
  onStopListening,
  onSpeakReply,
  onStopSpeaking,
  onSend,
}: VoiceModeProps) {
  if (!isOpen) return null;

  const copy = STATE_COPY[state];
  const isBusy = state === "listening" || state === "processing" || state === "speaking";

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center sm:items-center">
      <div
        onClick={onClose}
        aria-hidden="true"
        className="absolute inset-0 bg-black/65 backdrop-blur-sm"
      />

      <div
        role="dialog"
        aria-modal="true"
        aria-label="Voice mode"
        className="animate-rise relative w-full max-w-md rounded-t-3xl border border-line bg-surface p-6 pb-[max(1.5rem,env(safe-area-inset-bottom))] shadow-2xl sm:rounded-3xl"
      >
        <div className="flex items-start justify-between">
          <div>
            <h2 className="text-sm font-semibold text-ink">{copy.title}</h2>
            <p className="mt-0.5 text-[12px] text-muted">{copy.hint}</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close voice mode"
            className="rounded-lg p-1.5 text-muted transition-colors hover:bg-elevated hover:text-ink"
          >
            <CloseIcon />
          </button>
        </div>

        <div className="mt-6 flex flex-col items-center gap-4">
          <Waveform active={isBusy} speaking={state === "speaking"} />

          {transcript && (
            <p className="max-h-24 w-full overflow-y-auto rounded-xl border border-line bg-elevated/60 px-3 py-2 text-center text-[13px] text-ink">
              {transcript}
            </p>
          )}

          {error && (
            <p role="alert" className="w-full rounded-xl border border-red-500/30 bg-red-500/10 px-3 py-2 text-center text-[12px] text-red-400">
              {error}
            </p>
          )}
        </div>

        <div className="mt-6 flex items-center justify-center gap-3">
          <button
            type="button"
            onClick={state === "listening" ? onStopListening : onStartListening}
            disabled={!isSpeechInputSupported || state === "processing"}
            aria-label={state === "listening" ? "Stop listening" : "Start listening"}
            title={
              isSpeechInputSupported
                ? "Speak your message"
                : "Speech input is not supported in this browser"
            }
            className={cn(
              "flex size-14 items-center justify-center rounded-full transition-all",
              !isSpeechInputSupported || state === "processing"
                ? "cursor-not-allowed bg-elevated text-muted/40"
                : state === "listening"
                  ? "bg-red-500/20 text-red-400"
                  : "bg-accent text-white shadow-lg shadow-accent/25 hover:opacity-90 active:scale-95",
            )}
          >
            {state === "listening" ? <StopIcon width={20} height={20} /> : <MicIcon width={22} height={22} />}
          </button>

          <button
            type="button"
            onClick={state === "speaking" ? onStopSpeaking : onSpeakReply}
            disabled={!isSpeechOutputSupported || !replyText.trim()}
            aria-label={state === "speaking" ? "Stop speaking" : "Speak the latest reply"}
            title={
              isSpeechOutputSupported
                ? "Read the latest reply"
                : "Speech output is not supported in this browser"
            }
            className={cn(
              "flex size-12 items-center justify-center rounded-full border transition-all",
              !isSpeechOutputSupported || !replyText.trim()
                ? "cursor-not-allowed border-line bg-elevated text-muted/40"
                : state === "speaking"
                  ? "border-accent bg-accent/15 text-accent"
                  : "border-line bg-elevated text-muted hover:text-ink",
            )}
          >
            <SpeakerIcon width={20} height={20} />
          </button>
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

        <p className="mt-4 text-center text-[11px] text-muted/90">
          Voice runs in your browser. No audio is stored.
        </p>
      </div>
    </div>
  );
}