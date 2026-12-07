"use client";

import { GearIcon, MenuIcon, MoonIcon, PlusIcon, SunIcon } from "@/components/icons";
import { LogoMenu } from "@/components/brand/LogoMenu";
import type { ThemeId } from "@/lib/settings";
import { cn } from "@/lib/utils";

interface AppHeaderProps {
  onOpenSidebar: () => void;
  onOpenPlugins: () => void;
  onOpenSettings: () => void;
  settingsButtonRef: React.RefObject<HTMLButtonElement | null>;
  /** The sidebar toggle; the drawer refocuses it when it closes. */
  sidebarButtonRef: React.RefObject<HTMLButtonElement | null>;
  /** The logo menu button; the Creator Studio refocuses it when it closes. */
  studioButtonRef: React.RefObject<HTMLButtonElement | null>;
  theme: ThemeId;
  onToggleTheme: () => void;
  /** Opens the Creator Studio dashboard from the header logo menu. */
  onOpenCreatorStudio: () => void;
}

/**
 * Compact top bar.
 *
 * Left: a circular menu button and the plugins button.
 * Right: the theme and settings controls, and the supplied Supreme AI mark,
 * which is also the menu button.
 */
export function AppHeader({
  onOpenSidebar,
  onOpenPlugins,
  onOpenSettings,
  settingsButtonRef,
  sidebarButtonRef,
  studioButtonRef,
  theme,
  onToggleTheme,
  onOpenCreatorStudio,
}: AppHeaderProps) {
  return (
    <header className="flex shrink-0 items-center gap-2 border-b border-line px-3 py-2.5 sm:px-4">
      {/* Circular menu button, as in the reference drawing. */}
      <button
        ref={sidebarButtonRef}
        type="button"
        onClick={onOpenSidebar}
        aria-label="Open sidebar"
        title="Open sidebar"
        className="flex size-10 shrink-0 items-center justify-center rounded-full border border-line bg-surface/70 text-ink transition-colors hover:border-line-strong hover:bg-elevated active:scale-95"
      >
        <MenuIcon width={17} height={17} />
      </button>

      {/*
        The label is the only part that hides on the narrowest phones
        (below 375px), where the full bar would push the avatar past the
        right edge; the button stays, reachable by its aria-label, and the
        sidebar carries no second copy of this action.
      */}
      <button
        type="button"
        onClick={onOpenPlugins}
        aria-label="Get Plugins"
        title="Get Plugins"
        className={cn(
          "flex shrink-0 items-center gap-1.5 rounded-full border border-line bg-surface/70 px-3 py-2.5",
          "text-[13px] font-medium text-ink transition-colors",
          "hover:border-line-strong hover:bg-elevated active:scale-95",
        )}
      >
        <PlusIcon width={15} height={15} className="shrink-0" />
        <span className="max-[374px]:hidden">Get Plugins</span>
      </button>

      <div className="flex-1" />

      {/* Theme and settings are also in the sidebar, so they are hidden on the
          narrowest screens to keep the bar uncluttered. */}
      <button
        type="button"
        onClick={onToggleTheme}
        aria-label={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
        title={theme === "dark" ? "Light theme" : "Dark theme"}
        className="hidden size-10 shrink-0 items-center justify-center rounded-full text-muted transition-colors hover:bg-elevated hover:text-ink sm:flex"
      >
        {theme === "dark" ? <SunIcon width={17} height={17} /> : <MoonIcon width={17} height={17} />}
      </button>

      <button
        ref={settingsButtonRef}
        type="button"
        onClick={onOpenSettings}
        aria-label="Open settings"
        title="Settings"
        className="hidden size-10 shrink-0 items-center justify-center rounded-full text-muted transition-colors hover:bg-elevated hover:text-ink sm:flex"
      >
        <GearIcon width={17} height={17} />
      </button>

      {/* Supplied Supreme AI mark, in the top-right corner on every screen
          size. It is a menu button, so unlike the controls above it it never
          hides on a narrow display. */}
      <LogoMenu
        theme={theme}
        onOpenCreatorStudio={onOpenCreatorStudio}
        buttonRef={studioButtonRef}
      />
    </header>
  );
}