/**
 * Shared data shapes for the Supreme AI chat UI.
 *
 * Note on `role`:
 * - "user"      = a message the person typed
 * - "assistant" = a reply from a real AI model (only created after Step 3, the backend)
 * - "notice"    = an informational message from our own app (never an AI reply)
 *
 * The "notice" role exists so the UI never has to pretend an AI answered
 * before a real AI backend is connected.
 */

export type ChatRole = "user" | "assistant" | "notice";

export type AttachmentKind = "image" | "document";

/**
 * Information about a file the user attached.
 *
 * This holds METADATA ONLY - never the file bytes. Saving base64 blobs into
 * localStorage would blow past the browser's storage quota, so the file itself
 * is sent to the API for that one request and then discarded.
 */
export interface AttachmentMeta {
  name: string;
  mimeType: string;
  size: number;
  kind: AttachmentKind;
}

export interface ChatMessage {
  id: string;
  role: ChatRole;
  content: string;
  createdAt: number;
  /** Optional, so chats saved before this feature still load correctly. */
  attachment?: AttachmentMeta;
}

export interface Chat {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  messages: ChatMessage[];
}