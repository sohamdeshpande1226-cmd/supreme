"use client";

import { useEffect, useRef, useState } from "react";
import { CheckIcon, ChevronDownIcon } from "@/components/icons";
import { MODELS } from "@/lib/ai/models";
import { cn } from "@/lib/utils";

interface ModelSelectorProps {
  /** Currently chosen model id. */
  value: string;
  onChange: (modelId: string) => void;
}

/**
 * Compact model picker for the top bar.
 *
 * Only models that the backend has explicitly allowed can be sent, so this
 * menu lists exactly the ids the server will accept.
 */
export function ModelSelector({ value, onChange }: ModelSelectorProps) {
  const [isOpen, setIsOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);

  // Close when clicking away or pressing Escape, matching normal menu behaviour.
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

  const current = MODELS.find((model) => model.id === value) ?? MODELS[0];

  return (
    <div ref={containerRef} className="relative">
      <button
        ref={buttonRef}
        type="button"
        onClick={() => setIsOpen((open) => !open)}
        aria-haspopup="listbox"
        aria-expanded={isOpen}
        aria-label={`Model: ${current.label}. Change model`}
        className={cn(
          "flex items-center gap-1.5 rounded-full border border-line bg-surface/70 px-3 py-1.5",
          "text-[13px] font-medium text-ink transition-colors hover:border-line-strong hover:bg-elevated",
          isOpen && "border-accent/50 bg-elevated",
        )}
      >
        <span className="max-w-[7.5rem] truncate sm:max-w-none">{current.label}</span>
        <ChevronDownIcon
          width={14}
          height={14}
          className={cn(
            "shrink-0 text-muted transition-transform duration-200",
            isOpen && "rotate-180",
          )}
        />
      </button>

      {isOpen && (
        <div
          role="listbox"
          aria-label="Choose a model"
          className="animate-fade absolute right-0 z-50 mt-2 w-72 overflow-hidden rounded-2xl border border-line bg-surface p-1 shadow-2xl shadow-black/40"
        >
          {MODELS.map((model) => {
            const isSelected = model.id === current.id;

            return (
              <button
                key={model.id}
                type="button"
                role="option"
                aria-selected={isSelected}
                onClick={() => {
                  onChange(model.id);
                  setIsOpen(false);
                }}
                className={cn(
                  "flex w-full items-start gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors",
                  isSelected ? "bg-elevated" : "hover:bg-elevated/70",
                )}
              >
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1.5 text-[13px] font-medium text-ink">
                    {model.label}
                    {isSelected && <CheckIcon width={13} height={13} className="text-accent" />}
                  </span>
                  <span className="mt-0.5 block text-[11px] leading-snug text-muted/90">
                    {model.hint}
                  </span>
                </span>
              </button>
            );
          })}

          <p className="px-2.5 pt-2 pb-1.5 text-[11px] leading-snug text-muted/90">
            All of these are fast, lightweight models.
          </p>
        </div>
      )}
    </div>
  );
}