/**
 * Browser speech support: feature detection and small type shims.
 *
 * Uses the native Web Speech API, so there is no API key and no cost.
 *
 * Support differs by browser:
 * - Speech to text  : Chrome and Edge only (Safari has it on some devices).
 * - Text to speech  : supported almost everywhere, including Safari and Firefox.
 *
 * Both are detected at runtime so the UI can hide or disable what is missing
 * rather than throwing.
 */

/** Minimal shape of a recognition result entry. */
interface SpeechRecognitionAlternativeLike {
  readonly transcript: string;
}

interface SpeechRecognitionResultLike {
  readonly isFinal: boolean;
  readonly length: number;
  readonly [index: number]: SpeechRecognitionAlternativeLike;
}

export interface SpeechRecognitionEventLike {
  readonly resultIndex: number;
  readonly results: { readonly length: number; readonly [index: number]: SpeechRecognitionResultLike };
}

export interface SpeechRecognitionErrorLike {
  readonly error: string;
  readonly message?: string;
}

/** The part of SpeechRecognition this app actually uses. */
export interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  start(): void;
  stop(): void;
  abort(): void;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: SpeechRecognitionErrorLike) => void) | null;
  onstart: (() => void) | null;
  onend: (() => void) | null;
}

export type SpeechRecognitionConstructor = new () => SpeechRecognitionLike;

/**
 * Returns the constructor when the browser can do speech to text, else null.
 * `webkit` prefixed in Chrome, unprefixed elsewhere.
 */
export function getSpeechRecognition(): SpeechRecognitionConstructor | null {
  if (typeof window === "undefined") return null;

  const scope = window as unknown as {
    SpeechRecognition?: SpeechRecognitionConstructor;
    webkitSpeechRecognition?: SpeechRecognitionConstructor;
  };

  return scope.SpeechRecognition ?? scope.webkitSpeechRecognition ?? null;
}

/** True when the browser can read text aloud. */
export function isSpeechSynthesisSupported(): boolean {
  return typeof window !== "undefined" && "speechSynthesis" in window;
}

/** True when the page is served over a secure origin (mic needs one). */
export function isSecureContextForSpeech(): boolean {
  if (typeof window === "undefined") return false;
  return window.isSecureContext || window.location.hostname === "localhost";
}

/**
 * Languages offered for speech to text.
 *
 * This is a convenience list, not a hard limit: the browser decides what it
 * actually accepts, and unknown codes are still passed through if a caller
 * needs something else.
 */
export const SPEECH_INPUT_LANGUAGES = [
  { code: "auto", label: "Auto (browser default)" },
  { code: "en-IN", label: "English - India" },
  { code: "en-US", label: "English - United States" },
  { code: "en-GB", label: "English - United Kingdom" },
  { code: "hi-IN", label: "Hindi" },
  { code: "mr-IN", label: "Marathi" },
  { code: "bn-IN", label: "Bengali" },
  { code: "gu-IN", label: "Gujarati" },
  { code: "kn-IN", label: "Kannada" },
  { code: "ta-IN", label: "Tamil" },
  { code: "te-IN", label: "Telugu" },
  { code: "ml-IN", label: "Malayalam" },
  { code: "pa-IN", label: "Punjabi" },
  { code: "ur-PK", label: "Urdu" },
  { code: "es-ES", label: "Spanish" },
  { code: "fr-FR", label: "French" },
  { code: "de-DE", label: "German" },
  { code: "pt-BR", label: "Portuguese - Brazil" },
  { code: "ru-RU", label: "Russian" },
  { code: "zh-CN", label: "Chinese - Mandarin" },
  { code: "ja-JP", label: "Japanese" },
  { code: "ko-KR", label: "Korean" },
  { code: "ar-SA", label: "Arabic" },
  { code: "tr-TR", label: "Turkish" },
  { code: "vi-VN", label: "Vietnamese" },
] as const;

/** Turns a recognition error code into something a person can act on. */
export function describeSpeechError(error: string): string {
  switch (error) {
    case "not-allowed":
    case "service-not-allowed":
      return "Microphone access was blocked. Allow it in your browser settings, then try again.";
    case "permission-denied":
      return "Microphone permission was denied. Please allow microphone access.";
    case "no-speech":
      return "No speech was detected. Please try again.";
    case "audio-capture":
      return "No microphone was found on this device.";
    case "network":
      return "Speech recognition needs a network connection and could not reach the service.";
    case "aborted":
      return "";
    case "language-not-supported":
      return "That language is not supported by this browser's speech recognition.";
    default:
      return `Voice input failed (${error}).`;
  }
}

/** Joins base text and a spoken fragment without doubling spaces. */
export function joinSpokenText(base: string, spoken: string): string {
  const trimmedBase = base.replace(/\s+$/, "");
  const trimmedSpoken = spoken.trim();

  if (!trimmedSpoken) return trimmedBase;
  if (!trimmedBase) return trimmedSpoken;

  return `${trimmedBase} ${trimmedSpoken}`;
}