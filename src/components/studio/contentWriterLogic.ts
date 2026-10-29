/**
 * AI Content Writer: option lists, prompt briefs and request building.
 *
 * Deliberately free of React and of any RUNTIME project import (only
 * `import type`, which the TypeScript loader erases). That is what lets these
 * rules be unit tested on Node's built-in test runner with no DOM and no test
 * framework - see tests/content-writer.test.ts.
 *
 * WHERE THE KEY LIVES
 * -------------------
 * A brief is an ordinary user message. The chat endpoint has no separate
 * system-prompt field, so every instruction travels inside the message it
 * applies to. The component sends the finished messages to the SAME
 * /api/chat endpoint the chat uses, so the API key stays on the server and
 * every existing guard (origin check, rate limit, payload caps, model
 * allowlist) applies to content writing unchanged.
 *
 * LANGUAGE
 * --------
 * The rule "Write the entire content in X" is phrased on purpose: it both
 * names the language for the model and matches the backend's explicit
 * language-switch detection, so the reply language is decided by this form
 * rather than guessed from the script of the English brief.
 */

import type { ChatMessage } from "../../lib/chat/types";

export interface WriterOption {
  /** Stable id, kept in component state. */
  id: string;
  /** Label shown in the picker. */
  label: string;
}

export interface LengthOption extends WriterOption {
  /** Sentence handed to the model, without the "Length:" prefix. */
  guide: string;
}

/** The five content types this tool offers. */
export const CONTENT_TYPES: readonly WriterOption[] = [
  { id: "youtube-script", label: "YouTube Script" },
  { id: "instagram-caption", label: "Instagram Caption" },
  { id: "reel-script", label: "Reel Script" },
  { id: "blog", label: "Blog" },
  { id: "social-post", label: "Social Media Post" },
];

/** The four tones this tool offers. */
export const TONES: readonly WriterOption[] = [
  { id: "professional", label: "Professional" },
  { id: "friendly", label: "Friendly" },
  { id: "funny", label: "Funny" },
  { id: "educational", label: "Educational" },
];

export interface LanguageOption extends WriterOption {
  /**
   * Native script to name for the model, when the language's own name is not
   * enough to pin the script.
   *
   * Verified in practice: asking for "Hindi" on its own once came back in
   * Roman letters (Hinglish), because an English brief invites an English
   * alphabet. Naming the script removes the guess. Left off for languages
   * normally written in Latin letters.
   */
  script?: string;
}

/**
 * Languages the writer can be asked for.
 *
 * Hinglish is listed as its own choice because it is a real request (Roman
 * letters, Hindi-English mix) that the model would otherwise second-guess.
 * The backend's language engine supports any language the model knows, so
 * this list is a convenience, not a hard limit.
 */
export const CONTENT_LANGUAGES: readonly LanguageOption[] = [
  { id: "en", label: "English" },
  { id: "hi", label: "Hindi", script: "Devanagari script" },
  { id: "hinglish", label: "Hinglish", script: "Roman letters" },
  { id: "mr", label: "Marathi", script: "Devanagari script" },
  { id: "bn", label: "Bengali", script: "Bengali script" },
  { id: "pa", label: "Punjabi", script: "Gurmukhi script" },
  { id: "gu", label: "Gujarati", script: "Gujarati script" },
  { id: "ta", label: "Tamil", script: "Tamil script" },
  { id: "te", label: "Telugu", script: "Telugu script" },
  { id: "ml", label: "Malayalam", script: "Malayalam script" },
  { id: "kn", label: "Kannada", script: "Kannada script" },
  { id: "ur", label: "Urdu", script: "Nastaliq script" },
  { id: "es", label: "Spanish" },
  { id: "fr", label: "French" },
  { id: "de", label: "German" },
  { id: "ar", label: "Arabic", script: "Arabic script" },
  { id: "ja", label: "Japanese", script: "Japanese script with kanji and kana" },
  { id: "zh", label: "Chinese", script: "Chinese characters" },
];

export const LENGTHS: readonly LengthOption[] = [
  {
    id: "short",
    label: "Short",
    guide: "the shortest natural length for this format - about 100 words, or a few lines",
  },
  {
    id: "medium",
    label: "Medium",
    guide: "a complete, well-paced piece of about 300 words",
  },
  {
    id: "long",
    label: "Long",
    guide: "full depth of about 800 to 1200 words, split into clear sections",
  },
];

export interface WriterOptions {
  contentType: string;
  tone: string;
  language: string;
  length: string;
}

export const DEFAULT_OPTIONS: WriterOptions = {
  contentType: "youtube-script",
  tone: "friendly",
  language: "en",
  length: "medium",
};

/**
 * Input ceilings.
 *
 * The server truncates any single message at 8,000 characters
 * (MAX_MESSAGE_LENGTH in src/app/api/chat/route.ts). A brief adds its own
 * instructions on top, so the pasted content is capped below that to keep the
 * WHOLE message inside the limit - otherwise the tail of the user's content
 * would be silently cut before the model ever saw it.
 */
export const MAX_TOPIC_LENGTH = 1_200;
export const MAX_CONTENT_LENGTH = 7_000;

const DEFAULT_LENGTH_GUIDE = LENGTHS[1].guide;

function labelOf(list: readonly WriterOption[], id: string, fallback: string): string {
  return list.find((option) => option.id === id)?.label ?? fallback;
}

function lengthGuide(id: string): string {
  return LENGTHS.find((item) => item.id === id)?.guide ?? DEFAULT_LENGTH_GUIDE;
}

/** The language line, naming the script when the label alone leaves it ambiguous. */
function languageLine(options: WriterOptions): string {
  const language = CONTENT_LANGUAGES.find((item) => item.id === options.language);
  const label = language?.label ?? "English";

  return language?.script
    ? `- Write the entire content in ${label} (${language.script}).`
    : `- Write the entire content in ${label}.`;
}

/** Requirements shared by every brief, in the same order each time. */
function requirementLines(options: WriterOptions): string[] {
  return [
    `- Tone: ${labelOf(TONES, options.tone, "Friendly")}.`,
    `- Length: ${lengthGuide(options.length)}.`,
    languageLine(options),
  ];
}

const OUTPUT_RULES = [
  "- Return only the finished content, ready to copy and paste: no commentary before or after, no questions and no placeholders.",
  "- Plain text only: start with a title line, then use short paragraphs or sections. No markdown tables and no HTML.",
];

/** The message sent for a fresh Generate. */
export function buildGenerateBrief(options: WriterOptions, topic: string): string {
  const typeLabel = labelOf(CONTENT_TYPES, options.contentType, "content");

  return [
    "You are a professional content writer. This is a writing task, not a conversation.",
    "",
    `Write a ${typeLabel} on the topic below.`,
    "",
    "TOPIC:",
    topic.trim(),
    "",
    "Requirements:",
    ...requirementLines(options),
    ...OUTPUT_RULES,
  ].join("\n");
}

/** The message sent for Improve, carrying the user's own content. */
export function buildImproveBrief(options: WriterOptions, content: string): string {
  return [
    "You are a professional content editor. This is a writing task, not a conversation.",
    "",
    "Improve the content below.",
    "",
    "Requirements:",
    ...requirementLines(options),
    "- Improve clarity, grammar, flow, structure and engagement. Keep the original meaning and every fact - do not add information that is not there.",
    "- Return only the improved content, ready to copy and paste: no commentary, no explanations and no questions.",
    "- Plain text only: no markdown tables and no HTML.",
    "",
    "CONTENT TO IMPROVE:",
    '"""',
    content.trim(),
    '"""',
  ].join("\n");
}

/**
 * The message appended for Regenerate.
 *
 * The previous reply is added to the request by the caller, so the model is
 * asked here only to differ from it - which is what makes a regeneration a
 * NEW version rather than the same answer twice.
 */
export function buildRegenerateBrief(options: WriterOptions): string {
  return [
    "Write a completely different version of the content you produced in your last reply: a different angle, a different structure and different wording, covering the same subject.",
    "",
    "Requirements:",
    ...requirementLines(options),
    "- Return only the new version, ready to copy and paste: no commentary, no explanations and no questions.",
    "- Plain text only: no markdown tables and no HTML.",
  ].join("\n");
}

/**
 * Builds a message without importing the shared id helper.
 *
 * `crypto.randomUUID` only exists in secure contexts, and this tool must also
 * work when the app is opened from a plain-IP address on the local network,
 * so the same fallback the chat store uses is repeated here.
 */
function newMessage(role: "user" | "assistant", content: string): ChatMessage {
  const id =
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(16).slice(2)}`;

  return { id, role, content, createdAt: Date.now() };
}

export function buildGenerateRequest(
  options: WriterOptions,
  topic: string,
): ChatMessage[] {
  return [newMessage("user", buildGenerateBrief(options, topic))];
}

export function buildImproveRequest(
  options: WriterOptions,
  content: string,
): ChatMessage[] {
  return [newMessage("user", buildImproveBrief(options, content))];
}

/**
 * Extends the request that produced the current output with the output
 * itself and a "make it different" turn.
 *
 * The input array is never mutated: the caller keeps `history` as the thing
 * that actually produced what is on screen, and a failed regeneration must
 * leave it exactly as it was.
 */
export function buildRegenerateRequest(
  options: WriterOptions,
  history: ChatMessage[],
  currentContent: string,
): ChatMessage[] {
  return [
    ...history,
    newMessage("assistant", currentContent),
    newMessage("user", buildRegenerateBrief(options)),
  ];
}

/** Name used when the result is downloaded as a plain-text file. */
export function contentFileName(date: Date = new Date()): string {
  return `supreme-ai-content-${date.toISOString().slice(0, 10)}.txt`;
}

// ---------------------------------------------------------------------------
// Copy to clipboard
// ---------------------------------------------------------------------------

/**
 * The clipboard capabilities the page actually has.
 *
 * `writeText` is ABSENT on a non-secure origin: a plain-IP http:// address
 * exposes no `navigator.clipboard` at all, so calling it directly would
 * throw every time on the app's LAN URL. `execCopy` is the legacy
 * synchronous path used as the fallback.
 *
 * Both are injected rather than read from globals so this decision can be
 * unit tested without a DOM.
 */
export interface ClipboardCapabilities {
  writeText?: ((text: string) => Promise<void>) | undefined;
  execCopy?: ((text: string) => boolean) | undefined;
}

export type CopyOutcome = "copied" | "failed";

/**
 * Copies the whole text and reports what actually happened.
 *
 * Tries the Clipboard API first, then falls back to the legacy copy
 * command. The fallback matters twice over: on insecure origins there is no
 * Clipboard API to try, and even on localhost it can reject (permission
 * denied, or the document is not focused at the moment of the write).
 *
 * The UI must only say "Copied!" when a path genuinely returned success -
 * an optimistic result here would be a fake outcome.
 */
export async function copyText(
  text: string,
  capabilities: ClipboardCapabilities = {},
): Promise<CopyOutcome> {
  if (capabilities.writeText) {
    try {
      await capabilities.writeText(text);
      return "copied";
    } catch {
      // Rejected (permission/unfocused) - fall through to the legacy path.
    }
  }

  if (!capabilities.execCopy) return "failed";

  try {
    return capabilities.execCopy(text) ? "copied" : "failed";
  } catch {
    return "failed";
  }
}
