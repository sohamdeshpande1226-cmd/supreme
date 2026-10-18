"use client";

import { GearIcon, MenuIcon, MoonIcon, PlusIcon, SunIcon } from "@/components/icons";
import type { ThemeId } from "@/lib/settings";
import { cn } from "@/lib/utils";
import { ModelSelector } from "./ModelSelector";

interface AppHeaderProps {
  onOpenSidebar: () => void;
  onOpenPlugins: () => void;
  onOpenSettings: () => void;
  settingsButtonRef: React.RefObject<HTMLButtonElement | null>;
  model: string;
  onModelChange: (modelId: string) => void;
  theme: ThemeId;
  onToggleTheme: () => void;
}

/**
 * Compact top bar.
 *
 * Left: a circular menu button and the plugins button.
 * Right: the model selector, with the theme and settings controls.
 */
export function AppHeader({
  onOpenSidebar,
  onOpenPlugins,
  onOpenSettings,
  settingsButtonRef,
  model,
  onModelChange,
  theme,
  onToggleTheme,
}: AppHeaderProps) {
  return (
    <header className="flex shrink-0 items-center gap-2 border-b border-line px-3 py-2.5 sm:px-4">
      {/* Circular menu button, as in the reference drawing. */}
      <button
        type="button"
        onClick={onOpenSidebar}
        aria-label="Open sidebar"
        title="Open sidebar"
        className="flex size-9 shrink-0 items-center justify-center rounded-full border border-line bg-surface/70 text-ink transition-colors hover:border-line-strong hover:bg-elevated active:scale-95"
      >
        <MenuIcon width={17} height={17} />
      </button>

      <button
        type="button"
        onClick={onOpenPlugins}
        className={cn(
          "flex shrink-0 items-center gap-1.5 rounded-full border border-line bg-surface/70 px-3 py-1.5",
          "text-[13px] font-medium text-ink transition-colors",
          "hover:border-line-strong hover:bg-elevated active:scale-95",
        )}
      >
        <PlusIcon width={15} height={15} />
        <span>Get Plugins</span>
      </button>

      <div className="flex-1" />

      <ModelSelector value={model} onChange={onModelChange} />

      {/* Theme and settings are also in the sidebar, so they are hidden on the
          narrowest screens to keep the bar uncluttered. */}
      <button
        type="button"
        onClick={onToggleTheme}
        aria-label={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
        title={theme === "dark" ? "Light theme" : "Dark theme"}
        className="hidden size-9 shrink-0 items-center justify-center rounded-full text-muted transition-colors hover:bg-elevated hover:text-ink sm:flex"
      >
        {theme === "dark" ? <SunIcon width={17} height={17} /> : <MoonIcon width={17} height={17} />}
      </button>

      <button
        ref={settingsButtonRef}
        type="button"
        onClick={onOpenSettings}
        aria-label="Open settings"
        title="Settings"
        className="hidden size-9 shrink-0 items-center justify-center rounded-full text-muted transition-colors hover:bg-elevated hover:text-ink sm:flex"
      >
        <GearIcon width={17} height={17} />
      </button>
    </header>
  );
}