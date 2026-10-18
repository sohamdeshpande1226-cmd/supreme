/**
 * Universal language handling for Supreme AI.
 *
 * DESIGN IDEA
 * ------------
 * We deliberately do NOT try to name the user's language here. A fixed list of
 * languages would cap support at whatever we guessed, would misfire on the
 * long tail (Romanised Marathi, Latin-script Tamil, Dari, Hinglish...), and
 * would wrongly assume Latin script means "English or Hindi".
 *
 * Instead this module measures the things that are objectively checkable and
 * that genuinely change how the model should answer:
 *
 *   - which writing system (script) the user wrote in
 *   - whether they wrote in their native script or in Roman letters
 *   - whether they mixed more than one script (code-switching)
 *   - whether they explicitly asked to change language
 *   - what the conversation has been using so far
 *
 * Naming the language itself is left to the model, which is already far more
 * capable at it than any lookup table we could ship. Nothing here restricts
 * which languages work: adding a new one requires no code change.
 */

/** Writing systems we can recognise by Unicode range. */
export type ScriptId =
  | "latin"
  | "devanagari"
  | "bengali"
  | "gurmukhi"
  | "gujarati"
  | "oriya"
  | "tamil"
  | "telugu"
  | "kannada"
  | "malayalam"
  | "sinhala"
  | "thai"
  | "lao"
  | "tibetan"
  | "myanmar"
  | "khmer"
  | "georgian"
  | "armenian"
  | "hebrew"
  | "arabic"
  | "syriac"
  | "thaana"
  | "ethiopic"
  | "cherokee"
  | "greek"
  | "cyrillic"
  | "hangul"
  | "kana"
  | "han"
  | "bopomofo";

/**
 * Unicode ranges per script. This is a list of *writing systems*, not
 * languages, so one entry covers every language that uses that script.
 */
const SCRIPT_RANGES: Array<[ScriptId, RegExp]> = [
  ["latin", /\p{Script=Latin}/u],
  ["devanagari", /\p{Script=Devanagari}/u],
  ["bengali", /\p{Script=Bengali}/u],
  ["gurmukhi", /\p{Script=Gurmukhi}/u],
  ["gujarati", /\p{Script=Gujarati}/u],
  ["oriya", /\p{Script=Oriya}/u],
  ["tamil", /\p{Script=Tamil}/u],
  ["telugu", /\p{Script=Telugu}/u],
  ["kannada", /\p{Script=Kannada}/u],
  ["malayalam", /\p{Script=Malayalam}/u],
  ["sinhala", /\p{Script=Sinhala}/u],
  ["thai", /\p{Script=Thai}/u],
  ["lao", /\p{Script=Lao}/u],
  ["tibetan", /\p{Script=Tibetan}/u],
  ["myanmar", /\p{Script=Myanmar}/u],
  ["khmer", /\p{Script=Khmer}/u],
  ["georgian", /\p{Script=Georgian}/u],
  ["armenian", /\p{Script=Armenian}/u],
  ["hebrew", /\p{Script=Hebrew}/u],
  ["arabic", /\p{Script=Arabic}/u],
  ["syriac", /\p{Script=Syriac}/u],
  ["thaana", /\p{Script=Thaana}/u],
  ["ethiopic", /\p{Script=Ethiopic}/u],
  ["cherokee", /\p{Script=Cherokee}/u],
  ["greek", /\p{Script=Greek}/u],
  ["cyrillic", /\p{Script=Cyrillic}/u],
  ["hangul", /\p{Script=Hangul}/u],
  ["kana", /\p{Script=Hiragana}|\p{Script=Katakana}/u],
  ["han", /\p{Script=Han}/u],
  ["bopomofo", /\p{Script=Bopomofo}/u],
];

const SCRIPT_LABELS: Record<ScriptId, string> = {
  latin: "Latin (Roman) letters",
  devanagari: "Devanagari",
  bengali: "Bengali",
  gurmukhi: "Gurmukhi",
  gujarati: "Gujarati",
  oriya: "Oriya",
  tamil: "Tamil",
  telugu: "Telugu",
  kannada: "Kannada",
  malayalam: "Malayalam",
  sinhala: "Sinhala",
  thai: "Thai",
  lao: "Lao",
  tibetan: "Tibetan",
  myanmar: "Myanmar",
  khmer: "Khmer",
  georgian: "Georgian",
  armenian: "Armenian",
  hebrew: "Hebrew",
  arabic: "Arabic",
  syriac: "Syriac",
  thaana: "Thaana",
  ethiopic: "Ethiopic",
  cherokee: "Cherokee",
  greek: "Greek",
  cyrillic: "Cyrillic",
  hangul: "Hangul",
  kana: "Japanese kana",
  han: "Chinese characters",
  bopomofo: "Bopomofo",
};

/** A single character can belong to several scripts; count it for each. */
function countScripts(text: string): Map<ScriptId, number> {
  const counts = new Map<ScriptId, number>();
  const letters = [...text];

  for (const character of letters) {
    for (const [script, pattern] of SCRIPT_RANGES) {
      if (pattern.test(character)) {
        counts.set(script, (counts.get(script) ?? 0) + 1);
      }
    }
  }

  return counts;
}

export interface ScriptProfile {
  /** Writing system with the most characters, or null for no letters. */
  dominant: ScriptId | null;
  /** Share of letters that are Latin. */
  latinRatio: number;
  /** True when the user wrote in Roman letters. */
  isRomanised: boolean;
  /** True when two or more scripts are meaningfully present. */
  isMixed: boolean;
  /** The strongest non-Latin script, when one is present. */
  secondary: ScriptId | null;
  letterCount: number;
}

export function analyseScript(text: string): ScriptProfile {
  const counts = countScripts(text);
  const total = [...counts.values()].reduce((sum, value) => sum + value, 0);

  if (total === 0) {
    return {
      dominant: null,
      latinRatio: 0,
      isRomanised: false,
      isMixed: false,
      secondary: null,
      letterCount: 0,
    };
  }

  let dominant: ScriptId | null = null;
  let dominantCount = 0;

  for (const [script, count] of counts) {
    if (count > dominantCount) {
      dominant = script;
      dominantCount = count;
    }
  }

  const latinCount = counts.get("latin") ?? 0;

  // A second script carrying real weight means the user code-switched.
  const meaningful = [...counts.entries()].filter(([, count]) => count / total >= 0.15);
  const nonLatin = [...counts.entries()].filter(
    ([script, count]) => script !== "latin" && count / total >= 0.15,
  );

  let secondary: ScriptId | null = null;
  let secondaryCount = 0;

  for (const [script, count] of nonLatin) {
    if (count > secondaryCount) {
      secondary = script;
      secondaryCount = count;
    }
  }

  return {
    dominant,
    latinRatio: latinCount / total,
    isRomanised: dominant === "latin",
    isMixed: meaningful.length > 1,
    secondary,
    letterCount: total,
  };
}

/**
 * Phrases that mean "answer me in a different language".
 *
 * These cover Latin-script and Devanagari phrasing. Detection is only an
 * optimisation: if it misses, the model still follows the user's request
 * because the base directive tells it to honour such requests.
 */
const SWITCH_REQUEST_PATTERNS: RegExp[] = [
  // Latin script, many languages share these borrowings.
  /\b(reply|answer|respond|speak|write|translate|switch|change|tell|bol|bata|batao|likh|samadha| jawab)\b[^.?!]{0,30}\b(in|to|mein|par|me)\b/i,
  // Devanagari scripts.
  /(उत्तर|जवाब|बताइए|बतावा|सांगा|लिखिए|लिहा|बदलिए|उत्तर दो|जवाब दो)/,
];

/** True when the user appears to ask for a different response language. */
export function looksLikeLanguageSwitchRequest(text: string): boolean {
  return SWITCH_REQUEST_PATTERNS.some((pattern) => pattern.test(text));
}

/** Minimal shape so this module has no project imports. */
interface Turn {
  role: string;
  content: string;
}

export interface LanguageDirective {
  /** Instructions handed to the model. */
  instruction: string;
  source: "switch-request" | "current-message" | "conversation" | "default";
  profile: ScriptProfile | null;
}

/** Words in a short reply, used to judge whether it carries a real signal. */
function wordCount(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

/** Describes a profile in words the model can act on. */
function describeProfile(profile: ScriptProfile): string[] {
  const notes: string[] = [];

  if (!profile.dominant) return notes;

  const label = SCRIPT_LABELS[profile.dominant];

  if (profile.isRomanised) {
    notes.push(
      `The user writes in Roman (Latin) letters. Their language may be written in Latin script rather than its native script. Answer in the SAME Roman-script form of that same language. Do NOT convert your answer into a native non-Latin script, and do NOT assume Roman script means English - work out which language they are actually using and mirror it.`,
    );
  } else {
    notes.push(`The user writes in ${label} script. Answer in that same script.`);
  }

  if (profile.isMixed && profile.secondary && profile.secondary !== profile.dominant) {
    notes.push(
      `The user mixes scripts (mainly ${label} with ${SCRIPT_LABELS[profile.secondary]}). Reply with a natural mix in the same way, without forcing one language.`,
    );
  }

  return notes;
}

/**
 * Decides how the model should choose its reply language.
 *
 * Priority:
 *  1. The user asked to change language -> let them lead, keep it short.
 *  2. A full message carries its own signal -> follow it, so switching works.
 *  3. A short reply such as "thanks" -> keep the conversation's language.
 */
export function resolveLanguageDirective(messages: Turn[]): LanguageDirective {
  const userTurns = messages.filter((message) => message.role === "user");

  const latest = userTurns[userTurns.length - 1]?.content ?? "";

  // 1. Explicit request to change language.
  if (latest && looksLikeLanguageSwitchRequest(latest)) {
    return {
      instruction: buildInstruction(null, true),
      source: "switch-request",
      profile: null,
    };
  }

  // 2. A substantial message is its own signal.
  if (latest && wordCount(latest) >= 4) {
    return {
      instruction: buildInstruction(analyseScript(latest), false),
      source: "current-message",
      profile: null,
    };
  }

  // 3. Too short to judge: stay with whatever the conversation has used.
  const previous = [...userTurns]
    .slice(0, -1)
    .reverse()
    .map((message) => analyseScript(message.content))
    .find((profile) => profile.dominant !== null);

  if (previous) {
    return {
      instruction: buildInstruction(previous, false),
      source: "conversation",
      profile: previous,
    };
  }

  // Nothing to go on (first turn was very short).
  return {
    instruction: buildInstruction(latest ? analyseScript(latest) : null, false),
    source: "default",
    profile: null,
  };
}

/** Builds the language section of the system prompt. */
function buildInstruction(profile: ScriptProfile | null, isSwitchRequest: boolean): string {
  const parts: string[] = [
    "LANGUAGE RULES:",
    "Identify the language the user is writing in and reply in that exact same language. Support every language you can handle, including regional languages, dialects and minority languages.",
    "Match their script and writing style exactly: if they use their native script, use it; if they type a language in Roman letters, answer in Roman letters too.",
    "Do not translate their message and do not switch languages on your own.",
    "If the user mixes languages, match their dominant language and reply naturally in the same mixed style.",
    "Keep using the same language for the rest of the conversation unless the user switches or asks for a change.",
  ];

  if (isSwitchRequest) {
    parts.push(
      "The user is explicitly asking you to change language. Comply: use the language they named.",
    );

    return parts.join(" ");
  }

  if (profile) {
    parts.push(...describeProfile(profile));
  }

  return parts.join(" ");
}