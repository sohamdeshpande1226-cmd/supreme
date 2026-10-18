/**
 * File attachment rules shared by the browser and the server.
 *
 * Keeping both sides on this one module means a file that the UI accepts is
 * exactly the set of files the backend accepts. The server still re-checks
 * every value, because anything from a browser can be faked.
 */

import type { AttachmentKind } from "./chat/types";

export const IMAGE_MIME_TYPES = ["image/png", "image/jpeg", "image/webp"] as const;
export const DOCUMENT_MIME_TYPES = ["application/pdf", "text/plain"] as const;

/** Largest image we accept: 4 MB. */
export const MAX_IMAGE_BYTES = 4 * 1024 * 1024;

/** Largest document we accept: 6 MB. */
export const MAX_DOCUMENT_BYTES = 6 * 1024 * 1024;

/** Hard ceiling for any single upload. */
export const MAX_FILE_BYTES = Math.max(MAX_IMAGE_BYTES, MAX_DOCUMENT_BYTES);

/** `accept` attribute for the file input. */
export const FILE_INPUT_ACCEPT = [
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".pdf",
  ".txt",
  ...IMAGE_MIME_TYPES,
  ...DOCUMENT_MIME_TYPES,
].join(",");

/**
 * `accept` values for the "+" attachment menu.
 *
 * Each entry matches exactly what the server accepts for that category, so the
 * menu can never offer a type that would then be rejected.
 */
export const IMAGE_INPUT_ACCEPT = [".png", ".jpg", ".jpeg", ".webp", ...IMAGE_MIME_TYPES].join(",");

export const DOCUMENT_INPUT_ACCEPT = [".pdf", ".txt", ...DOCUMENT_MIME_TYPES].join(",");

/** Some browsers report the non-standard "image/jpg"; normalise it. */
export function normaliseMimeType(mimeType: string): string {
  const value = mimeType.trim().toLowerCase().split(";")[0];
  return value === "image/jpg" ? "image/jpeg" : value;
}

export function isImageMimeType(mimeType: string): boolean {
  return (IMAGE_MIME_TYPES as readonly string[]).includes(normaliseMimeType(mimeType));
}

export function isDocumentMimeType(mimeType: string): boolean {
  return (DOCUMENT_MIME_TYPES as readonly string[]).includes(normaliseMimeType(mimeType));
}

/** Returns the file category, or null when the type is not supported. */
export function getAttachmentKind(mimeType: string): AttachmentKind | null {
  if (isImageMimeType(mimeType)) return "image";
  if (isDocumentMimeType(mimeType)) return "document";
  return null;
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;

  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Validates a file's type and size.
 * Returns null when the file is fine, otherwise a message to show the user.
 */
export function validateAttachment(
  file: { name: string; mimeType: string; size: number },
): string | null {
  const kind = getAttachmentKind(file.mimeType);

  if (!kind) {
    return "Unsupported file type. Upload a PNG, JPG, WEBP, PDF or TXT file.";
  }

  const limit = kind === "image" ? MAX_IMAGE_BYTES : MAX_DOCUMENT_BYTES;
  const label = kind === "image" ? "images" : "documents";

  if (file.size <= 0) {
    return "That file appears to be empty.";
  }

  if (file.size > limit) {
    return `That file is too large. Maximum size for ${label} is ${formatFileSize(limit)}.`;
  }

  return null;
}