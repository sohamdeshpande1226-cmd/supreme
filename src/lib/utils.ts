/** Small helpers shared across the UI. */

/** Joins class names and drops empty ones. Keeps Tailwind classes tidy. */
export function cn(...classes: Array<string | false | null | undefined>): string {
  return classes.filter(Boolean).join(" ");
}

/** Creates a unique id without needing to install a package. */
export function createId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

/** Formats a timestamp as a short time, e.g. "14:05". */
export function formatTime(timestamp: number): string {
  return new Date(timestamp).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** Turns a timestamp into a friendly label for the chat history list. */
export function formatRelativeTime(timestamp: number): string {
  const diffMs = Date.now() - timestamp;
  const diffMinutes = Math.floor(diffMs / 60_000);

  if (diffMinutes < 1) return "Just now";
  if (diffMinutes < 60) return `${diffMinutes}m ago`;

  const diffHours = Math.floor(diffMinutes / 60);
  if (diffHours < 24) return `${diffHours}h ago`;

  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 7) return `${diffDays}d ago`;

  return new Date(timestamp).toLocaleDateString([], {
    month: "short",
    day: "numeric",
  });
}

/** Current time, wrapped so it is never called during render. */
export function nowTimestamp(): number {
  return Date.now();
}

/**
 * Builds a chat title from the first message, cutting on a word boundary so
 * titles never end mid-word (e.g. "web pro…").
 */
export function createChatTitle(text: string, maxLength = 42): string {
  const singleLine = text.replace(/\s+/g, " ").trim();

  if (singleLine.length <= maxLength) return singleLine;

  const clipped = singleLine.slice(0, maxLength);
  const lastSpace = clipped.lastIndexOf(" ");

  // Only cut at a space if that still leaves a useful amount of text.
  return `${(lastSpace > 20 ? clipped.slice(0, lastSpace) : clipped).trimEnd()}…`;
}