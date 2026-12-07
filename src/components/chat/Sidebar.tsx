"use client";

import { useEffect, useRef, useState } from "react";
import {
  ChatIcon,
  CloseIcon,
  GearIcon,
  PanelIcon,
  PlusIcon,
  SearchIcon,
  TrashIcon,
} from "@/components/icons";
import type { Chat } from "@/lib/chat/types";
import type { ThemeId } from "@/lib/settings";
import { cn, formatRelativeTime } from "@/lib/utils";
import { SupremeLogo } from "@/components/brand/SupremeLogo";

interface SidebarProps {
  chats: Chat[];
  activeChatId: string | null;
  isOpen: boolean;
  isCollapsed: boolean;
  /** Picks the logo colourway that stays legible in the active theme. */
  theme: ThemeId;
  /**
   * The header's "Open sidebar" button. Closing the drawer with focus
   * inside it hands focus back here instead of dropping it on <body>.
   */
  triggerRef: React.RefObject<HTMLButtonElement | null>;
  /**
   * True while a full-screen modal (Creator Studio) covers the screen:
   * the drawer must be inert then, whatever its own open state says.
   */
  forceInert?: boolean;
  onClose: () => void;
  onToggleCollapse: () => void;
  onOpenSettings: () => void;
  onNewChat: () => void;
  onSelectChat: (id: string) => void;
  onDeleteChat: (id: string) => void;
  searchQuery: string;
  onSearchChange: (query: string) => void;
}

/** Filters chats by title or by any message text inside them. */
function matchesQuery(chat: Chat, query: string): boolean {
  if (!query) return true;

  const needle = query.toLowerCase();
  if (chat.title.toLowerCase().includes(needle)) return true;

  return chat.messages.some((message) => message.content.toLowerCase().includes(needle));
}

export function Sidebar({
  chats,
  activeChatId,
  isOpen,
  isCollapsed,
  theme,
  triggerRef,
  forceInert,
  onClose,
  onToggleCollapse,
  onOpenSettings,
  onNewChat,
  onSelectChat,
  onDeleteChat,
  searchQuery,
  onSearchChange,
}: SidebarProps) {
  const visibleChats = chats.filter((chat) => matchesQuery(chat, searchQuery));
  const isSearching = searchQuery.trim().length > 0;

  /**
   * The row waiting for a second click before it deletes anything.
   *
   * A whole conversation used to disappear on one click of the trash icon,
   * and it cannot be undone, so deleting now asks first.
   */
  const [confirmingId, setConfirmingId] = useState<string | null>(null);

  const asideRef = useRef<HTMLElement>(null);

  /**
   * Whether the layout is at the `lg` breakpoint (1024px, Tailwind's
   * default), where the drawer stops being an overlay and becomes a docked
   * column. `inert` has to follow the layout, not just `isOpen`: a closed
   * drawer below lg is out of the tab order, while the docked column at lg
   * and up stays fully interactive even though `isOpen` is false there.
   * Server render assumes the narrow layout, then the effect corrects it on
   * hydration - the same value both sides, so there is no mismatch.
   */
  const [isWide, setIsWide] = useState(false);

  useEffect(() => {
    const query = window.matchMedia("(min-width: 1024px)");
    const update = () => setIsWide(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);

  /**
   * Closes the drawer and, when focus was inside it, hands focus back to
   * the header button that opened it. Focus that already moved elsewhere
   * (New Chat focuses the composer) is left alone, and a plain pointer
   * click on the backdrop never had focus inside to begin with.
   */
  function closeDrawer() {
    const focusWasInside = asideRef.current?.contains(document.activeElement) ?? false;
    onClose();
    if (focusWasInside) triggerRef.current?.focus();
  }

  /*
   * Derived, not reset in an effect: a confirmation only means anything while
   * its chat is still listed. If it disappears underneath the row (a new
   * search, a chat removed in another tab) the buttons simply stop rendering,
   * which is exactly the reset, without a cascading setState.
   */
  const confirmingChatId = visibleChats.some((chat) => chat.id === confirmingId)
    ? confirmingId
    : null;

  // Move focus onto the confirmation, because the button that was clicked is
  // replaced by it and a keyboard user would otherwise be left on <body>.
  useEffect(() => {
    if (!confirmingChatId) return;

    const frame = window.requestAnimationFrame(() => {
      asideRef.current?.querySelector<HTMLButtonElement>("[data-chat-confirm]")?.focus();
    });

    return () => window.cancelAnimationFrame(frame);
  }, [confirmingChatId]);

  return (
    <>
      {/* Mobile backdrop: tap to close the drawer. */}
      <div
        onClick={closeDrawer}
        aria-hidden="true"
        className={cn(
          "fixed inset-0 z-30 bg-black/60 backdrop-blur-sm transition-opacity lg:hidden",
          isOpen ? "opacity-100" : "pointer-events-none opacity-0",
        )}
      />

      <aside
        ref={asideRef}
        aria-label="Chat sidebar"
        // Closed below lg (and always, while a full-screen modal covers the
        // drawer): out of the tab order and the accessibility tree, so a
        // keyboard user can never land on an off-canvas panel. The docked
        // lg column is never inert.
        inert={forceInert || (!isOpen && !isWide)}
        onKeyDown={(event) => {
          // Escape closes the open drawer. A modal dialog above it
          // (aria-modal) owns Escape whenever it holds focus, and the
          // delete-confirmation inside already stops its own Escape from
          // reaching here.
          if (event.key !== "Escape" || !isOpen) return;
          if (document.querySelector('[aria-modal="true"]')) return;
          event.stopPropagation();
          closeDrawer();
        }}
        className={cn(
          "fixed inset-y-0 left-0 z-40 flex w-72 shrink-0 flex-col border-r border-line bg-surface",
          "transition-[transform,width] duration-200 lg:static lg:translate-x-0",
          isOpen ? "translate-x-0" : "-translate-x-full",
          isCollapsed && "lg:hidden",
        )}
      >
        <div className="flex items-center justify-between px-4 py-4">
          <div className="flex min-w-0 items-center gap-2.5">
            <SupremeLogo theme={theme} size={28} />
            <span className="truncate text-[15px] font-semibold tracking-[0.14em] text-ink">
              SUPREME AI
            </span>
          </div>

          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={onToggleCollapse}
              aria-label="Collapse sidebar"
              className="hidden size-10 items-center justify-center rounded-lg text-muted transition-colors hover:bg-elevated hover:text-ink lg:flex"
            >
              <PanelIcon />
            </button>

            <button
              type="button"
              onClick={closeDrawer}
              aria-label="Close menu"
              className="flex size-10 items-center justify-center rounded-lg text-muted transition-colors hover:bg-elevated hover:text-ink lg:hidden"
            >
              <CloseIcon />
            </button>
          </div>
        </div>

        <div className="space-y-2 px-3 pb-3">
          <button
            type="button"
            onClick={() => {
              onNewChat();
              closeDrawer();
            }}
            className="flex w-full items-center justify-center gap-2 rounded-xl bg-ink px-4 py-2.5 text-sm font-medium text-canvas transition-opacity hover:opacity-90"
          >
            <PlusIcon width={16} height={16} />
            New Chat
          </button>

          <div className="relative">
            <SearchIcon
              width={15}
              height={15}
              className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-muted/90"
            />
            <input
              type="search"
              value={searchQuery}
              onChange={(event) => onSearchChange(event.target.value)}
              placeholder="Search chats"
              aria-label="Search chats"
              className="w-full rounded-xl border border-line bg-elevated/40 py-2.5 pr-3 pl-9 text-sm text-ink outline-none transition-colors placeholder:text-muted/90 focus:border-accent/50"
            />
          </div>
        </div>

        <div className="flex-1 overflow-y-auto px-3 pb-4">
          <p className="px-2 pb-2 text-[11px] font-medium tracking-wider text-muted/90 uppercase">
            {isSearching ? "Results" : "Chat History"}
          </p>

          {visibleChats.length === 0 ? (
            <div className="px-2 py-1">
              <p className="text-sm text-muted/90">
                {isSearching ? "No matching chats." : "No chats yet."}
              </p>
              {!isSearching && (
                <p className="mt-1 text-xs text-muted/90">
                  Start a conversation and it will appear here.
                </p>
              )}
            </div>
          ) : (
            <ul className="space-y-1">
              {visibleChats.map((chat) => (
                <li key={chat.id}>
                  <div
                    className={cn(
                      "group flex items-center gap-2 rounded-lg px-2 py-2 transition-colors",
                      chat.id === activeChatId
                        ? "bg-elevated text-ink"
                        : "text-muted hover:bg-elevated/60 hover:text-ink",
                    )}
                  >
                    <button
                      type="button"
                      onClick={() => {
                        onSelectChat(chat.id);
                        closeDrawer();
                      }}
                      aria-current={chat.id === activeChatId ? "true" : undefined}
                      className="flex min-w-0 flex-1 items-center gap-2 text-left"
                    >
                      <ChatIcon width={15} height={15} className="shrink-0 opacity-70" />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm">{chat.title}</span>
                        <span className="block text-[11px] text-muted/90">
                          {formatRelativeTime(chat.updatedAt)}
                        </span>
                      </span>
                    </button>

                    {confirmingChatId === chat.id ? (
                      <span
                        className="flex shrink-0 items-center gap-1"
                        onKeyDown={(event) => {
                          if (event.key !== "Escape") return;
                          // Keep Escape from reaching the panel behind it.
                          event.stopPropagation();
                          setConfirmingId(null);
                        }}
                      >
                        <button
                          type="button"
                          data-chat-confirm
                          onClick={() => {
                            setConfirmingId(null);
                            onDeleteChat(chat.id);
                          }}
                          aria-label={`Confirm delete chat ${chat.title}`}
                          className="rounded-md bg-ink px-2 py-1 text-[11px] font-medium text-canvas transition-opacity hover:opacity-90"
                        >
                          Delete
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmingId(null)}
                          aria-label={`Cancel deleting chat ${chat.title}`}
                          className="rounded-md px-2 py-1 text-[11px] text-muted transition-colors hover:text-ink"
                        >
                          Cancel
                        </button>
                      </span>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setConfirmingId(chat.id)}
                        aria-label={`Delete chat ${chat.title}`}
                        className="rounded-md p-1.5 text-muted/90 opacity-0 transition hover:text-ink focus-visible:opacity-100 group-hover:opacity-100"
                      >
                        <TrashIcon width={15} height={15} />
                      </button>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="border-t border-line p-2 pb-[max(0.5rem,env(safe-area-inset-bottom))]">
          <button
            type="button"
            onClick={onOpenSettings}
            className="flex w-full items-center gap-2 rounded-lg px-2 py-2.5 text-sm text-muted transition-colors hover:bg-elevated hover:text-ink"
          >
            <GearIcon width={16} height={16} />
            Settings
          </button>

          <p className="px-2 pt-1 pb-1 text-[11px] text-muted/90">Private to this browser</p>
        </div>
      </aside>
    </>
  );
}