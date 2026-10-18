"use client";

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
import { cn, formatRelativeTime } from "@/lib/utils";

interface SidebarProps {
  chats: Chat[];
  activeChatId: string | null;
  isOpen: boolean;
  isCollapsed: boolean;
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

  return (
    <>
      {/* Mobile backdrop: tap to close the drawer. */}
      <div
        onClick={onClose}
        aria-hidden="true"
        className={cn(
          "fixed inset-0 z-30 bg-black/60 backdrop-blur-sm transition-opacity lg:hidden",
          isOpen ? "opacity-100" : "pointer-events-none opacity-0",
        )}
      />

      <aside
        aria-label="Chat sidebar"
        className={cn(
          "fixed inset-y-0 left-0 z-40 flex w-72 shrink-0 flex-col border-r border-line bg-surface",
          "transition-[transform,width] duration-200 lg:static lg:translate-x-0",
          isOpen ? "translate-x-0" : "-translate-x-full",
          isCollapsed && "lg:hidden",
        )}
      >
        <div className="flex items-center justify-between px-4 py-4">
          {/* Placeholder wordmark until the final logo is designed. */}
          <span className="text-[15px] font-semibold tracking-[0.14em] text-ink">
            SUPREME AI
          </span>

          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={onToggleCollapse}
              aria-label="Collapse sidebar"
              className="hidden rounded-lg p-1.5 text-muted transition-colors hover:bg-elevated hover:text-ink lg:block"
            >
              <PanelIcon />
            </button>

            <button
              type="button"
              onClick={onClose}
              aria-label="Close menu"
              className="rounded-lg p-1.5 text-muted transition-colors hover:bg-elevated hover:text-ink lg:hidden"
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
              onClose();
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
              className="w-full rounded-xl border border-line bg-elevated/40 py-2 pr-3 pl-9 text-sm text-ink outline-none transition-colors placeholder:text-muted/90 focus:border-accent/50"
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
                        onClose();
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

                    <button
                      type="button"
                      onClick={() => onDeleteChat(chat.id)}
                      aria-label={`Delete chat ${chat.title}`}
                      className="rounded-md p-1.5 text-muted/90 opacity-0 transition hover:text-ink focus-visible:opacity-100 group-hover:opacity-100"
                    >
                      <TrashIcon width={15} height={15} />
                    </button>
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
            className="flex w-full items-center gap-2 rounded-lg px-2 py-2 text-sm text-muted transition-colors hover:bg-elevated hover:text-ink"
          >
            <GearIcon width={16} height={16} />
            Settings
          </button>

          <p className="px-2 pt-1 pb-1 text-[11px] text-muted/90">Powered by Google Gemini</p>
        </div>
      </aside>
    </>
  );
}