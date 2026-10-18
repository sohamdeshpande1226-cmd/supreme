/**
 * Chat history store, backed by the browser's localStorage.
 *
 * localStorage is a small storage space built into the browser. It only lives on
 * this device, so chats disappear if you clear browser data. A real database
 * can be added later on the backend.
 *
 * Why useSyncExternalStore? See the note in ChatApp.tsx.
 */

import type { Chat, ChatMessage } from "./types";
import { createId } from "@/lib/utils";

const STORAGE_KEY = "sova-ai.chats.v1";
const CHANGE_EVENT = "sova-ai:chats-changed";
const EMPTY_CHATS: Chat[] = [];

// Cached so that repeated reads return the same value (React requires this).
let cachedRaw: string | null = null;
let cachedChats: Chat[] = EMPTY_CHATS;

function parseChats(raw: string): Chat[] {
  if (!raw) return EMPTY_CHATS;

  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as Chat[]) : EMPTY_CHATS;
  } catch {
    // Corrupted data should never crash the app.
    return EMPTY_CHATS;
  }
}

function readRaw(): string | null {
  try {
    return window.localStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
}

function commit(next: Chat[]): void {
  cachedRaw = null; // force a fresh read on the next snapshot call

  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Storage can be full or blocked by browser settings.
  }

  window.dispatchEvent(new Event(CHANGE_EVENT));
}

/** Reads the current chats. Used by React to render the list. */
export function getChatsSnapshot(): Chat[] {
  const raw = readRaw();

  if (raw !== cachedRaw) {
    cachedRaw = raw;
    cachedChats = parseChats(raw ?? "");
  }

  return cachedChats;
}

/** Used while rendering on the server, where localStorage does not exist. */
export function getChatsServerSnapshot(): Chat[] {
  return EMPTY_CHATS;
}

/** Re-renders the UI whenever chats change here or in another browser tab. */
export function subscribeToChats(onStoreChange: () => void): () => void {
  window.addEventListener(CHANGE_EVENT, onStoreChange);
  window.addEventListener("storage", onStoreChange);

  return () => {
    window.removeEventListener(CHANGE_EVENT, onStoreChange);
    window.removeEventListener("storage", onStoreChange);
  };
}

/** Creates a chat or replaces an existing one, keeping it at the top. */
export function saveChat(chat: Chat): void {
  const rest = getChatsSnapshot().filter((item) => item.id !== chat.id);
  commit([chat, ...rest]);
}

export function appendMessage(chatId: string, message: ChatMessage): void {
  commit(
    getChatsSnapshot().map((chat) =>
      chat.id === chatId
        ? { ...chat, messages: [...chat.messages, message], updatedAt: Date.now() }
        : chat,
    ),
  );
}

/** Adds an explanatory message, but only once per chat. */
export function appendNoticeOnce(chatId: string, content: string): void {
  const chat = getChatsSnapshot().find((item) => item.id === chatId);
  if (!chat) return;
  if (chat.messages.some((message) => message.role === "notice")) return;

  appendMessage(chatId, {
    id: createId(),
    role: "notice",
    content,
    createdAt: Date.now(),
  });
}

export function deleteChat(chatId: string): void {
  commit(getChatsSnapshot().filter((chat) => chat.id !== chatId));
}