"use client";

import { useEffect, useRef } from "react";
import { CloseIcon, InfoIcon } from "@/components/icons";

interface PluginsPanelProps {
  isOpen: boolean;
  onClose: () => void;
}

/**
 * Placeholder for the plugins feature.
 *
 * IMPORTANT: no plugins are installed and no plugin system exists yet. This
 * screen says exactly that rather than showing buttons that would not work.
 * Real integrations (web search, email, calendars) each need their own API
 * keys and server routes before they could be offered here.
 */
export function PluginsPanel({ isOpen, onClose }: PluginsPanelProps) {
  const panelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!isOpen) return;
    panelRef.current?.focus();
  }, [isOpen]);

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center sm:items-center">
      <div
        onClick={onClose}
        aria-hidden="true"
        className="absolute inset-0 bg-black/65 backdrop-blur-sm"
      />

      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="plugins-title"
        tabIndex={-1}
        onKeyDown={(event) => {
          if (event.key === "Escape") onClose();
        }}
        className="animate-rise relative w-full max-w-md rounded-t-3xl border border-line bg-surface p-6 pb-[max(1.5rem,env(safe-area-inset-bottom))] shadow-2xl outline-none sm:rounded-3xl"
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 id="plugins-title" className="text-sm font-semibold text-ink">
              Plugins
            </h2>
            <p className="mt-0.5 text-[12px] text-muted/90">
              Nothing is installed yet.
            </p>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close plugins"
            className="rounded-lg p-1.5 text-muted transition-colors hover:bg-elevated hover:text-ink"
          >
            <CloseIcon />
          </button>
        </div>

        <div className="mt-5 flex items-start gap-2.5 rounded-xl border border-line bg-elevated/50 px-3.5 py-3">
          <InfoIcon width={16} height={16} className="mt-0.5 shrink-0 text-accent" />
          <p className="text-[13px] leading-relaxed text-muted">
            This build has no plugin system. Nothing will be installed, and no
            buttons here would connect to an outside service.
          </p>
        </div>

        <h3 className="mt-5 text-[11px] font-medium tracking-wider text-muted/90 uppercase">
          What would be needed
        </h3>

        <ul className="mt-2.5 space-y-2 text-[13px] leading-relaxed text-muted">
          <li className="flex gap-2.5">
            <span className="mt-[7px] size-1 shrink-0 rounded-full bg-line-strong" />
            <span>
              An account with the service you want to connect, plus an API key.
            </span>
          </li>
          <li className="flex gap-2.5">
            <span className="mt-[7px] size-1 shrink-0 rounded-full bg-line-strong" />
            <span>
              A server route to hold the key and call that service, so the secret
              never reaches the browser.
            </span>
          </li>
          <li className="flex gap-2.5">
            <span className="mt-[7px] size-1 shrink-0 rounded-full bg-line-strong" />
            <span>
              A way to turn it on and off, and to show its errors honestly.
            </span>
          </li>
        </ul>

        <button
          type="button"
          onClick={onClose}
          className="mt-6 w-full rounded-xl bg-elevated px-4 py-2.5 text-sm font-medium text-ink transition-colors hover:bg-line"
        >
          Got it
        </button>
      </div>
    </div>
  );
}