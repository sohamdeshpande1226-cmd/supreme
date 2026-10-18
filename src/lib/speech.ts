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

import { analyseScript, type ScriptId } from "@/lib/ai/language";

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

/**
 * Voice-language hints per writing system.
 *
 * The browser cannot tell us which language a piece of text is, but we can
 * tell which SCRIPT it uses, and that is enough to pick a voice that can
 * actually pronounce it. Only scripts with a small set of obvious languages
 * are listed; Latin and Cyrillic span too many languages to guess, so they are
 * deliberately absent and fall back to the default voice.
 */
const SCRIPT_VOICE_HINTS: Partial<Record<ScriptId, readonly string[]>> = {
  devanagari: ["hi-IN", "mr-IN", "ne-NP", "mai-IN"],
  bengali: ["bn-IN", "bn-BD"],
  gurmukhi: ["pa-IN"],
  gujarati: ["gu-IN"],
  oriya: ["or-IN"],
  tamil: ["ta-IN", "ta-LK"],
  telugu: ["te-IN"],
  kannada: ["kn-IN"],
  malayalam: ["ml-IN"],
  sinhala: ["si-LK"],
  thai: ["th-TH"],
  lao: ["lo-LA"],
  tibetan: ["bo-CN", "bo-IN"],
  myanmar: ["my-MM"],
  khmer: ["km-KH"],
  georgian: ["ka-GE"],
  armenian: ["hy-AM"],
  hebrew: ["he-IL"],
  arabic: ["ar-SA", "ar-EG", "ar-AE"],
  syriac: ["syr", "syr-SY"],
  thaana: ["dv-MV"],
  ethiopic: ["am-ET"],
  cherokee: ["chr-US"],
  greek: ["el-GR"],
  hangul: ["ko-KR"],
  kana: ["ja-JP"],
  han: ["zh-CN", "zh-TW", "zh-HK"],
  bopomofo: ["zh-TW"],
};

/** Friendly names used in the "no voice installed" warning. */
const SCRIPT_DISPLAY_NAMES: Partial<Record<ScriptId, string>> = {
  devanagari: "Hindi or Marathi",
  bengali: "Bengali",
  gurmukhi: "Punjabi",
  gujarati: "Gujarati",
  oriya: "Odia",
  tamil: "Tamil",
  telugu: "Telugu",
  kannada: "Kannada",
  malayalam: "Malayalam",
  sinhala: "Sinhala",
  thai: "Thai",
  lao: "Lao",
  tibetan: "Tibetan",
  myanmar: "Burmese",
  khmer: "Khmer",
  georgian: "Georgian",
  armenian: "Armenian",
  hebrew: "Hebrew",
  arabic: "Arabic",
  syriac: "Syriac",
  thaana: "Dhivehi",
  ethiopic: "Amharic",
  cherokee: "Cherokee",
  greek: "Greek",
  hangul: "Korean",
  kana: "Japanese",
  han: "Chinese",
  bopomofo: "Chinese",
};

export interface VoiceMatch {
  /** Best available voice, or undefined to let the browser choose. */
  voice: SpeechSynthesisVoice | undefined;
  /** Script detected in the text, when one was. */
  script: ScriptId | null;
  /**
   * False only when we positively know no installed voice can read this text.
   * Stays true for Latin/Cyrillic text, where we cannot tell.
   */
  installed: boolean;
  /** Human label for the missing voice, e.g. "Tamil". */
  missingLabel: string | null;
}

/**
 * Chooses an installed voice that matches the script of `text`.
 *
 * Without this, asking a question in Hindi and reading the answer aloud uses an
 * English voice, which has no sound for Devanagari and produces silence.
 */
export function findVoiceForText(
  text: string,
  voices: SpeechSynthesisVoice[],
): VoiceMatch {
  const profile = analyseScript(text);
  const script = profile.dominant;

  if (!script) {
    return { voice: undefined, script: null, installed: true, missingLabel: null };
  }

  const hints = SCRIPT_VOICE_HINTS[script];

  // Latin and Cyrillic land here: too many languages to infer, so trust the
  // browser default rather than guessing wrong.
  if (!hints) {
    return { voice: undefined, script, installed: true, missingLabel: null };
  }

  const voice = voices.find((candidate) => {
    const lang = candidate.lang.toLowerCase().replace("_", "-");
    return hints.some((hint) => lang === hint.toLowerCase() || lang.startsWith(`${hint.toLowerCase()}-`));
  });

  if (voice) {
    return { voice, script, installed: true, missingLabel: null };
  }

  // Some systems expose a regional variant we did not list (for example
  // hi-IN versus hi-IN-x-...). Fall back to the bare language subtag.
  const byLanguage = voices.find((candidate) => {
    const lang = candidate.lang.toLowerCase().replace("_", "-");
    return hints.some((hint) => lang.split("-")[0] === hint.toLowerCase().split("-")[0]);
  });

  return byLanguage
    ? { voice: byLanguage, script, installed: true, missingLabel: null }
    : {
        voice: undefined,
        script,
        installed: false,
        missingLabel: SCRIPT_DISPLAY_NAMES[script] ?? "that language",
      };
}

/** Joins base text and a spoken fragment without doubling spaces. */
export function joinSpokenText(base: string, spoken: string): string {
  const trimmedBase = base.replace(/\s+$/, "");
  const trimmedSpoken = spoken.trim();

  if (!trimmedSpoken) return trimmedBase;
  if (!trimmedBase) return trimmedSpoken;

  return `${trimmedBase} ${trimmedSpoken}`;
}