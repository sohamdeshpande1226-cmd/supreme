"use client";

import { useEffect, useRef, useState } from "react";
import { ArrowLeftIcon, ArrowRightIcon, CloseIcon, InfoIcon } from "@/components/icons";
import { SupremeLogo } from "@/components/brand/SupremeLogo";
import type { ThemeId } from "@/lib/settings";
import { cn } from "@/lib/utils";
import { CREATOR_TOOLS, type CreatorTool } from "./studioTools";
import { ContentWriter } from "./ContentWriter";
import { ThumbnailMaker } from "./ThumbnailMaker";
import { VideoAnalyzer } from "./VideoAnalyzer";
import { PhotoStudio } from "./PhotoStudio";
import { SocialScheduler } from "./SocialScheduler";

interface CreatorStudioProps {
  isOpen: boolean;
  onClose: () => void;
  /** Chooses the logo colourway that stays legible in the active theme. */
  theme: ThemeId;
}

/**
 * Creator Studio — a nine-tool dashboard reached from the header logo menu.
 *
 * The studio is one overlay with two views rather than nine separate dialogs:
 * a dashboard, and the panel for whichever card was chosen. State is the tool
 * id, so going back is a single value change and the browser-like back button
 * is always the same control.
 *
 * Most tools are interface only: each panel states plainly what is missing
 * and what it would take to build it. The Photo Studio genuinely works - it
 * edits locally on a canvas without sending anything anywhere. The three AI
 * tools keep their full UI, but their AI backend has been removed, so they
 * report that AI is temporarily unavailable rather than faking output.
 */
export function CreatorStudio({ isOpen, onClose, theme }: CreatorStudioProps) {
  const [activeToolId, setActiveToolId] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<HTMLDivElement>(null);

  const activeTool = CREATOR_TOOLS.find((tool) => tool.id === activeToolId) ?? null;
  const viewKey = activeToolId ?? "dashboard";

  // Focus lands on the view when it opens and again after every navigation,
  // so keyboard and screen-reader users are told which view they are on.
  useEffect(() => {
    if (isOpen) viewRef.current?.focus();
  }, [isOpen, viewKey]);

  function handleClose() {
    setActiveToolId(null);
    onClose();
  }

  function handleKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape") {
      // Keep Escape from reaching listeners on document: the app shell's
      // drawer and menus are inert or closed behind this dialog, and none
      // of them should react to a key pressed inside it.
      event.stopPropagation();
      // Inside a tool, Escape steps back to the dashboard first; from the
      // dashboard it leaves the studio. One key, no trap.
      if (activeToolId) {
        setActiveToolId(null);
      } else {
        onClose();
      }
      return;
    }

    if (event.key !== "Tab") return;

    /*
     * Focus trap (Task 27): Tab and Shift+Tab cycle through the dialog's
     * own visible controls and can never land on the page behind it.
     * `aria-modal` alone does not enforce this in browsers - the inert
     * background helps, but the trap is what makes the boundary real even
     * if focus somehow sits outside (it is pulled back to the first or
     * last control, depending on direction).
     */
    const root = dialogRef.current;
    if (!root) return;

    const focusables = Array.from(
      root.querySelectorAll<HTMLElement>(
        'a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ),
    ).filter((element) => element.getClientRects().length > 0);

    if (focusables.length === 0) {
      event.preventDefault();
      return;
    }

    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const active = document.activeElement;
    const inside = active instanceof HTMLElement && root.contains(active);

    if (!inside) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus();
      return;
    }

    const index = focusables.indexOf(active);
    if (index === -1) {
      /*
       * Focus sits on a programmatically-focusable node (the view
       * container). The natural direction is only blocked when nothing in
       * that direction exists inside the dialog - then wrap; otherwise let
       * the browser take the next control, which is inside by definition.
       */
      const follows = focusables.some(
        (element) =>
          Boolean(active.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING),
      );
      const precedes = focusables.some(
        (element) =>
          Boolean(active.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_PRECEDING),
      );
      if (event.shiftKey ? !precedes : !follows) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      }
      return;
    }

    if (event.shiftKey && index === 0) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && index === focusables.length - 1) {
      event.preventDefault();
      first.focus();
    }
  }

  if (!isOpen) return null;

  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label="Creator Studio"
      onKeyDown={handleKeyDown}
      className="fixed inset-0 z-50 flex flex-col bg-canvas text-ink"
    >
      {/*
        The grid's side tracks hug their content and only the centre takes
        the slack, so the title keeps its full width on a 320px phone
        instead of being squeezed by equal thirds. `min-w-10` mirrors the
        close button's width when the back button is absent, keeping the
        title optically centred on the dashboard.
      */}
      <header className="grid shrink-0 grid-cols-[auto_1fr_auto] items-center gap-2 border-b border-line px-3 py-3 sm:px-5">
        <div className="flex min-w-10 justify-start">
          {activeTool && (
            <button
              type="button"
              onClick={() => setActiveToolId(null)}
              aria-label="Back to Creator Studio"
              title="Back to Creator Studio"
              className="flex items-center gap-1.5 rounded-full border border-line bg-surface/70 px-3 py-2.5 text-[13px] font-medium text-ink transition-colors hover:border-line-strong hover:bg-elevated active:scale-95"
            >
              <ArrowLeftIcon width={16} height={16} className="shrink-0" />
              <span className="hidden sm:inline">Creator Studio</span>
            </button>
          )}
        </div>

        <div className="flex min-w-0 items-center justify-center gap-2">
          <SupremeLogo theme={theme} size={18} />
          <span className="truncate text-[12px] font-semibold tracking-[0.16em] text-ink uppercase">
            Creator Studio
          </span>
        </div>

        <div className="flex justify-end">
          <button
            type="button"
            onClick={handleClose}
            aria-label="Close Creator Studio"
            title="Back to chat"
            className="flex size-10 shrink-0 items-center justify-center rounded-full text-muted transition-colors hover:bg-elevated hover:text-ink active:scale-95"
          >
            <CloseIcon width={17} height={17} />
          </button>
        </div>
      </header>

      <div
        key={viewKey}
        ref={viewRef}
        tabIndex={-1}
        className="flex-1 overflow-y-auto outline-none"
      >
        {activeTool ? (
          activeTool.id === "content-writer" ? (
            // Wired to the backend; every other card still opens the honest
            // "not connected" preview below.
            <ContentWriter onBack={() => setActiveToolId(null)} />
          ) : activeTool.id === "thumbnail-maker" ? (
            // Also wired: requests real images server-side and reports the
            // account's image-generation restriction instead of faking output.
            <ThumbnailMaker onBack={() => setActiveToolId(null)} />
          ) : activeTool.id === "video-analyzer" ? (
            // Also wired: sends the chosen clip to the analysis service
            // server-side and reports rate limits or unprocessable files
            // honestly instead of inventing an analysis.
            <VideoAnalyzer onBack={() => setActiveToolId(null)} />
          ) : activeTool.id === "photo-studio" ? (
            // The fourth exception: a local editor. No request leaves the
            // tab - photoLogic/photoEditor do the maths, the canvas draws
            // it, and exports come straight from the same paint path.
            <PhotoStudio onBack={() => setActiveToolId(null)} />
          ) : activeTool.id === "social-media-scheduler" ? (
            // Wired to the real scheduler APIs: accounts, scheduling,
            // editing, deleting and per-post logs all hit the database.
            // Publishing still needs the server's cron endpoint called,
            // and the panel states that plainly instead of implying it.
            <SocialScheduler onBack={() => setActiveToolId(null)} />
          ) : (
            <ToolPanel tool={activeTool} onBack={() => setActiveToolId(null)} />
          )
        ) : (
          <Dashboard theme={theme} onSelect={setActiveToolId} />
        )}
      </div>
    </div>
  );
}

/* --- Dashboard --------------------------------------------------------- */

function Dashboard({
  theme,
  onSelect,
}: {
  theme: ThemeId;
  onSelect: (toolId: string) => void;
}) {
  // Counted from the data so this sentence can never overstate (or
  // understate) how many tools are actually connected.
  const liveCount = CREATOR_TOOLS.filter((tool) => tool.isLive).length;
  const totalCount = CREATOR_TOOLS.length;

  return (
    <div className="animate-fade mx-auto w-full max-w-6xl px-4 py-9 sm:px-8 sm:py-14">
      <div className="flex flex-col items-center text-center">
        <div className="animate-rise flex size-16 items-center justify-center rounded-2xl border border-line bg-surface/60 shadow-xl shadow-accent/10">
          <SupremeLogo theme={theme} size={36} />
        </div>

        <h1 className="mt-6 text-3xl font-semibold tracking-tight text-ink sm:text-4xl">
          Creator Studio
        </h1>
        <p className="mt-3 text-sm text-muted sm:text-base">
          Turn your ideas into reality.
        </p>
        <span aria-hidden="true" className="silver-rule mt-5 h-px w-40" />
      </div>

      <ul className="mt-10 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {CREATOR_TOOLS.map((tool) => (
          <li key={tool.id}>
            <ToolCard tool={tool} onSelect={onSelect} />
          </li>
        ))}
      </ul>

      <p className="mx-auto mt-9 max-w-xl text-center text-[12px] leading-relaxed text-muted/90">
        {liveCount === 0
          ? `All ${totalCount} are interface previews. No external service is connected to them, and nothing is published or uploaded on your behalf.`
          : `${liveCount} of ${totalCount} tools are live in this build - wired, tested, and honest about failures. The rest are interface previews with nothing wired behind them. Nothing is published or uploaded on your behalf.`}
      </p>
    </div>
  );
}

function ToolCard({ tool, onSelect }: { tool: CreatorTool; onSelect: (id: string) => void }) {
  const Icon = tool.icon;

  return (
    <button
      type="button"
      onClick={() => onSelect(tool.id)}
      className="group relative flex h-full w-full flex-col overflow-hidden rounded-2xl border border-line bg-surface p-5 text-left transition-all duration-200 hover:-translate-y-1 hover:border-line-strong hover:shadow-xl hover:shadow-black/30"
    >
      {/* Silver highlight along the top edge, only while hovered. */}
      <span
        aria-hidden="true"
        className="card-sheen pointer-events-none absolute inset-x-0 top-0 h-px opacity-0 transition-opacity duration-300 group-hover:opacity-100"
      />

      <span className="flex items-start justify-between gap-3">
        <span className="silver-chip flex size-11 shrink-0 items-center justify-center rounded-xl transition-transform duration-200 group-hover:scale-105">
          <Icon width={20} height={20} strokeWidth={1.8} />
        </span>

        <span
          className={cn(
            "rounded-full border px-2 py-0.5 text-[10px] font-medium tracking-wider uppercase",
            tool.isLive
              ? // text-ink, not text-accent: the accent on a 10%-tinted badge
                // measures 4.41:1 on the card (3.46:1 in the light theme) and
                // fails WCAG AA. Ink clears 4.5:1 in both themes while the
                // accent still shows in the border and tint.
                "border-accent/40 bg-accent/10 text-ink"
              : "border-line bg-elevated text-muted",
          )}
        >
          {tool.isLive ? "Live" : "Preview"}
        </span>
      </span>

      <span className="mt-4 block text-[15px] font-semibold text-ink">{tool.title}</span>
      <span className="mt-1.5 block text-[13px] leading-relaxed text-muted">
        {tool.description}
      </span>

      <span className="mt-auto flex items-center gap-1.5 pt-5 text-[13px] font-medium text-ink/85 transition-all duration-200 group-hover:gap-2.5">
        Open tool
        <ArrowRightIcon
          width={15}
          height={15}
          className="text-muted transition-colors group-hover:text-ink"
        />
      </span>
    </button>
  );
}

/* --- Tool panel -------------------------------------------------------- */

function ToolPanel({ tool, onBack }: { tool: CreatorTool; onBack: () => void }) {
  const Icon = tool.icon;

  return (
    <div className="animate-fade mx-auto w-full max-w-3xl px-4 py-9 sm:px-8 sm:py-12">
      <div className="flex items-start gap-4">
        <span className="silver-chip flex size-12 shrink-0 items-center justify-center rounded-2xl">
          <Icon width={22} height={22} strokeWidth={1.8} />
        </span>

        <div className="min-w-0">
          <p className="text-[11px] font-medium tracking-[0.2em] text-muted uppercase">
            Creator Studio
          </p>
          <h1 className="mt-1 text-2xl font-semibold tracking-tight text-ink sm:text-3xl">
            {tool.title}
          </h1>
          <p className="mt-2 text-sm leading-relaxed text-muted">{tool.description}</p>
        </div>
      </div>

      <section className="mt-8 rounded-2xl border border-line bg-surface p-5 sm:p-6">
        <div className="flex items-center gap-2">
          <InfoIcon width={16} height={16} className="shrink-0 text-muted" />
          <h2 className="text-sm font-semibold text-ink">Not connected yet</h2>
        </div>

        <p className="mt-2.5 text-[13px] leading-relaxed text-muted">
          This is a preview of {tool.title}. Nothing is wired up behind it, so
          there is no control here that pretends to produce a result and no
          request leaves your browser from this panel.
        </p>

        <h3 className="mt-6 text-[11px] font-medium tracking-wider text-muted/90 uppercase">
          Not yet implemented
        </h3>
        <ul className="mt-2.5 list-none space-y-2 p-0">
          {tool.notImplemented.map((item) => (
            <li key={item} className="flex gap-2.5 text-[13px] leading-relaxed text-muted">
              <span
                aria-hidden="true"
                className="mt-[7px] size-1 shrink-0 rounded-full bg-line-strong"
              />
              <span>{item}</span>
            </li>
          ))}
        </ul>

        <div className="mt-6 rounded-xl border border-line bg-elevated/60 px-3.5 py-3">
          <p className="text-[11px] font-medium tracking-wider text-muted/90 uppercase">
            What it would need
          </p>
          <p className="mt-1.5 text-[13px] leading-relaxed text-muted">{tool.needs}</p>
        </div>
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
