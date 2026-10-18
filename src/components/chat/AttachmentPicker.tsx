"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  CloseIcon,
  DocumentIcon,
  ImageIcon,
  PaperclipIcon,
  PlusIcon,
} from "@/components/icons";
import {
  DOCUMENT_INPUT_ACCEPT,
  FILE_INPUT_ACCEPT,
  IMAGE_INPUT_ACCEPT,
  formatFileSize,
  getAttachmentKind,
  normaliseMimeType,
  validateAttachment,
} from "@/lib/attachments";
import type { AttachmentMeta } from "@/lib/chat/types";
import { cn } from "@/lib/utils";

/** The attachment currently selected in the composer. */
export interface PendingAttachment {
  file: File;
  meta: AttachmentMeta;
  /** Blob URL for the preview; null for documents. */
  previewUrl: string | null;
}

/**
 * Owns file selection state for the composer.
 * Validation rules come from the shared module so the UI and the API agree.
 */
export function useAttachmentPicker() {
  const [attachment, setAttachment] = useState<PendingAttachment | null>(null);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const previewRef = useRef<string | null>(null);

  // Object URLs hold the blob in memory, so they must always be released.
  const releasePreview = useCallback(() => {
    if (previewRef.current) {
      URL.revokeObjectURL(previewRef.current);
      previewRef.current = null;
    }
  }, []);

  // Release anything still open when the composer goes away.
  useEffect(() => releasePreview, [releasePreview]);

  const clear = useCallback(() => {
    releasePreview();
    setAttachment(null);
    setError(null);
  }, [releasePreview]);

  const handleChange = useCallback(
    (event: React.ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.[0];

      // Reset so picking the same file twice still triggers a change event.
      event.target.value = "";

      if (!file) return;

      const mimeType = normaliseMimeType(file.type);
      const kind = getAttachmentKind(mimeType);

      if (!kind) {
        releasePreview();
        setAttachment(null);
        setError("Unsupported file type. Upload a PNG, JPG, WEBP, PDF or TXT file.");
        return;
      }

      const meta: AttachmentMeta = { name: file.name, mimeType, size: file.size, kind };
      const problem = validateAttachment(meta);

      if (problem) {
        releasePreview();
        setAttachment(null);
        setError(problem);
        return;
      }

      releasePreview();

      const previewUrl = kind === "image" ? URL.createObjectURL(file) : null;
      previewRef.current = previewUrl;

      setError(null);
      setAttachment({ file, meta, previewUrl });
    },
    [releasePreview],
  );

  /**
   * Opens the native file dialog.
   *
   * `nextAccept` is written straight onto the element before clicking, because
   * the dialog reads the attribute the moment it opens. Waiting for a React
   * re-render would still show the previous filter.
   */
  const open = useCallback((nextAccept: string = FILE_INPUT_ACCEPT) => {
    const input = inputRef.current;
    if (!input) return;

    input.accept = nextAccept;
    input.click();
  }, []);

  return { attachment, error, inputRef, handleChange, open, clear };
}

/** Hidden native file input driven by the paperclip button. */
export function AttachmentInput({
  inputRef,
  onChange,
}: {
  inputRef: React.RefObject<HTMLInputElement | null>;
  onChange: (event: React.ChangeEvent<HTMLInputElement>) => void;
}) {
  return (
    <input
      ref={inputRef}
      type="file"
      accept={FILE_INPUT_ACCEPT}
      onChange={onChange}
      className="sr-only"
      aria-label="Choose a file to attach"
    />
  );
}

/**
 * The "+" button in the composer. Opens a small menu so the user can pick the
 * kind of file first, instead of facing a bare file browser.
 */
export function AttachmentMenuButton({
  onPick,
  disabled,
}: {
  onPick: (accept: string) => void;
  disabled: boolean;
}) {
  const [isOpen, setIsOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!isOpen) return;

    function handlePointerDown(event: MouseEvent) {
      if (!containerRef.current?.contains(event.target as Node)) {
        setIsOpen(false);
      }
    }

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        setIsOpen(false);
        buttonRef.current?.focus();
      }
    }

    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);

    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [isOpen]);

  const options = [
    {
      label: "Image",
      detail: "PNG, JPG or WEBP",
      accept: IMAGE_INPUT_ACCEPT,
      icon: <ImageIcon width={17} height={17} />,
    },
    {
      label: "Document",
      detail: "PDF or TXT",
      accept: DOCUMENT_INPUT_ACCEPT,
      icon: <DocumentIcon width={17} height={17} />,
    },
  ];

  return (
    <div ref={containerRef} className="relative shrink-0">
      <button
        ref={buttonRef}
        type="button"
        onClick={() => setIsOpen((open) => !open)}
        disabled={disabled}
        aria-haspopup="menu"
        aria-expanded={isOpen}
        aria-label="Add an attachment"
        title={disabled ? "Wait for the current reply to finish" : "Add an image or document"}
        className={cn(
          "flex size-9 items-center justify-center rounded-full transition-all",
          disabled
            ? "cursor-not-allowed text-muted/40"
            : "text-muted hover:bg-elevated hover:text-ink active:scale-95",
          isOpen && !disabled && "bg-elevated text-ink",
        )}
      >
        <PlusIcon width={18} height={18} />
      </button>

      {isOpen && !disabled && (
        <div
          role="menu"
          aria-label="Attachment type"
          className="animate-fade absolute bottom-full left-0 z-50 mb-2 w-56 overflow-hidden rounded-2xl border border-line bg-surface p-1 shadow-2xl shadow-black/40"
        >
          {options.map((option) => (
            <button
              key={option.label}
              type="button"
              role="menuitem"
              onClick={() => {
                onPick(option.accept);
                setIsOpen(false);
              }}
              className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors hover:bg-elevated"
            >
              <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-elevated text-ink">
                {option.icon}
              </span>
              <span className="min-w-0">
                <span className="block text-[13px] font-medium text-ink">{option.label}</span>
                <span className="block text-[11px] text-muted/90">{option.detail}</span>
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** Thumbnail / filename chip with a remove button, shown above the input. */
export function AttachmentPreview({
  attachment,
  error,
  onClear,
}: {
  attachment: PendingAttachment | null;
  error: string | null;
  onClear: () => void;
}) {
  if (!attachment && !error) return null;

  return (
    <div className="mb-2 space-y-1.5">
      {attachment && (
        <div className="animate-rise mx-auto flex w-full max-w-3xl items-center gap-3 rounded-xl border border-line bg-elevated/70 p-2 pr-3">
          {attachment.previewUrl ? (
            // A blob URL cannot go through next/image, so a plain img is used.
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={attachment.previewUrl}
              alt={attachment.meta.name}
              className="size-12 shrink-0 rounded-lg object-cover"
            />
          ) : (
            <span className="flex size-12 shrink-0 items-center justify-center rounded-lg bg-surface text-muted">
              <PaperclipIcon />
            </span>
          )}

          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm text-ink">{attachment.meta.name}</span>
            <span className="block text-[11px] text-muted/90">
              {attachment.meta.kind === "image" ? "Image" : "Document"} Â·{" "}
              {formatFileSize(attachment.meta.size)}
            </span>
          </span>

          <button
            type="button"
            onClick={onClear}
            aria-label={`Remove ${attachment.meta.name}`}
            className="rounded-lg p-1.5 text-muted transition-colors hover:bg-surface hover:text-ink"
          >
            <CloseIcon width={16} height={16} />
          </button>
        </div>
      )}

      {error && (
        <p
          role="alert"
          className="mx-auto w-full max-w-3xl text-center text-[12px] text-red-400"
        >
          {error}
        </p>
      )}
    </div>
  );
}