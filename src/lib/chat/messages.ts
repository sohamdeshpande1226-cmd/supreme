/** Helpers for creating chat messages outside of React components. */

import type { AttachmentMeta, ChatMessage, ChatRole } from "./types";
import { createId } from "@/lib/utils";

export function createMessage(
  role: ChatRole,
  content: string,
  attachment?: AttachmentMeta,
): ChatMessage {
  return {
    id: createId(),
    role,
    content,
    createdAt: Date.now(),
    ...(attachment ? { attachment } : {}),
  };
}