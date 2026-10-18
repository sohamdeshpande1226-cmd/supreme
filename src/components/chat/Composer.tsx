"use client";

import { useEffect, useRef } from "react";
import { SendIcon, StopIcon, WaveIcon } from "@/components/icons";
import { cn } from "@/lib/utils";
import {
  AttachmentInput,
  AttachmentMenuButton,
  AttachmentPreview,
  useAttachmentPicker,
} from "./AttachmentPicker";
import { MicButton } from "./MicButton";

/** Voice input controls, owned by the app so the voice panel can share them. */
export interface SpeechInputControls {
  isListening: boolean;
  isSupported: boolean;
  isInsecure: boolean;
  error: string | null;
  onToggle: () => void;
}

/** Base64 of the selected file, sent with the request and then discarded. */
export interface AttachmentUpload {
  name: string;
  mimeType: string;
  size: number;
  data: string;
}

interface ComposerProps {
  value: string;
  isBusy: boolean;
  onChange: (value: string) => void;
  onSubmit: (attachment: AttachmentUpload | null) => void;
  speech: SpeechInputControls;
  isVoiceModeOpen: boolean;
  onOpenVoiceMode: () => void;
  /** Lets the user cancel a reply that is still being generated. */
  onStop: () => void;
  /** Lets the parent focus the input, e.g. after picking a suggestion. */
  inputRef?: React.RefObject<HTMLTextAreaElement | null>;
}

const MAX_TEXTAREA_HEIGHT = 200;

/** Reads a File into base64. */
function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("Could not read the file."));
    reader.onload = () => {
      const result = reader.result;
      if (typeof result !== "string") {
        reject(new Error("Could not read the file."));
        return;
      }
      // Strip the "data:<mime>;base64," prefix that FileReader adds.
      resolve(result.slice(result.indexOf(",") + 1));
    };
    reader.readAsDataURL(file);
  });
}

export function Composer({
  value,
  isBusy,
  onChange,
  onSubmit,
  speech,
  isVoiceModeOpen,
  onOpenVoiceMode,
  onStop,
  inputRef,
}: ComposerProps) {
  const internalRef = useRef<HTMLTextAreaElement>(null);
  const textareaRef = inputRef ?? internalRef;
  const attachment = useAttachmentPicker();

  // Grow the box as the message gets longer, up to a limit.
  useEffect(() => {
    const element = textareaRef.current;
    if (!element) return;

    element.style.height = "auto";
    element.style.height = `${Math.min(element.scrollHeight, MAX_TEXTAREA_HEIGHT)}px`;
  }, [value, textareaRef]);

  // A message with only a file and no text is still worth sending.
  const canSend = (value.trim().length > 0 || attachment.attachment !== null) && !isBusy;

  async function handleSubmit() {
    if (!canSend) return;

    let upload: AttachmentUpload | null = null;

    if (attachment.attachment) {
      try {
        upload = {
          name: attachment.attachment.meta.name,
          mimeType: attachment.attachment.meta.mimeType,
          size: attachment.attachment.meta.size,
          data: await readFileAsBase64(attachment.attachment.file),
        };
      } catch {
        // Keep the attachment selected so the user can retry or remove it.
        return;
      }
    }

    onSubmit(upload);
    attachment.clear();
  }

  function handleKeyDown(event: React.KeyboardEvent<HTMLTextAreaElement>) {
    // Enter sends, Shift + Enter adds a new line.
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      if (canSend) void handleSubmit();
    }
  }

  return (
    <div className="shrink-0 px-3 pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] sm:px-6 sm:pb-5">
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (canSend) void handleSubmit();
        }}
        className="mx-auto w-full max-w-3xl"
      >
        <AttachmentPreview
          attachment={attachment.attachment}
          error={attachment.error}
          onClear={attachment.clear}
        />

        <AttachmentInput inputRef={attachment.inputRef} onChange={attachment.handleChange} />

        {/* The composer is a sibling of the scrolling area, so it can never
            overlap the last message and stays put above the mobile keyboard. */}
        <div className="flex items-end gap-1 rounded-[1.75rem] border border-line bg-surface/80 p-1.5 backdrop-blur-sm transition-[border-color,box-shadow] duration-200 focus-within:border-accent/60 focus-within:shadow-lg focus-within:shadow-accent/10 sm:gap-1.5 sm:p-2">
          <AttachmentMenuButton onPick={attachment.open} disabled={isBusy} />

          <textarea
            ref={textareaRef}
            rows={1}
            value={value}
            disabled={isBusy}
            onChange={(event) => onChange(event.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="Ask Supreme"
            aria-label="Ask Supreme"
            enterKeyHint="send"
            /* 16px on small screens stops iOS from zooming in on focus. */
            className={cn(
              "max-h-[160px] min-h-8 flex-1 resize-none bg-transparent px-1.5 py-1.5 text-base text-ink outline-none",
              "placeholder:text-muted",
              "disabled:opacity-60",
              "sm:min-h-9 sm:py-2 sm:text-[15px]",
            )}
          />

          <MicButton
            isListening={speech.isListening}
            isSupported={speech.isSupported}
            isInsecure={speech.isInsecure}
            disabled={isBusy}
            error={speech.error}
            onToggle={speech.onToggle}
          />

          {/* Circular voice-mode control, as in the reference drawing. */}
          <button
            type="button"
            onClick={onOpenVoiceMode}
            aria-label="Open voice mode"
            aria-pressed={isVoiceModeOpen}
            title="Voice mode"
            className={cn(
              "flex size-8 shrink-0 items-center justify-center rounded-full transition-all sm:size-9",
              isVoiceModeOpen
                ? "bg-accent/15 text-accent"
                : "text-muted hover:bg-elevated hover:text-ink active:scale-95",
            )}
          >
            <WaveIcon width={17} height={17} />
          </button>

          {/* Appears only once there is something to send, which keeps the
              empty composer exactly as drawn and leaves the input roomy. */}
          {(canSend || isBusy) && (
            <button
              type={isBusy ? "button" : "submit"}
              onClick={isBusy ? onStop : undefined}
              disabled={!isBusy && !canSend}
              aria-label={isBusy ? "Stop generating" : "Send message"}
              title={isBusy ? "Stop" : "Send"}
              className={cn(
                "flex size-8 shrink-0 items-center justify-center rounded-full transition-all sm:size-9",
                isBusy
                  ? "bg-elevated text-ink hover:bg-line active:scale-95"
                  : "bg-accent text-white shadow-md shadow-accent/25 hover:opacity-90 active:scale-95",
              )}
            >
              {isBusy ? <StopIcon width={15} height={15} /> : <SendIcon width={17} height={17} />}
            </button>
          )}
        </div>

        {/* Errors must be visible on phones, which have no hover tooltip. The
            previous version only rendered this while listening, so a denied
            microphone showed nothing at all. */}
        {speech.error && !speech.isListening && (
          <p
            role="alert"
            className="mt-2.5 text-center text-[11px] leading-relaxed text-red-400"
          >
            {speech.error}
          </p>
        )}

        {speech.isListening && (
          <p className="mt-2.5 text-center text-[11px] text-red-400">
            Listening... speak now, then press the stop button.
          </p>
        )}

        <p className="mt-2.5 text-center text-[11px] leading-relaxed text-muted/90">
          Replies are generated by Google Gemini.
          <span className="hidden sm:inline">
            {" "}
            Enter to send, Shift + Enter for a new line
          </span>
        </p>
      </form>
    </div>
  );
}