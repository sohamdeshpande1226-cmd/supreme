/**
 * Appearance preferences, stored in the browser (localStorage).
 *
 * Only appearance options live here. There is no account, no database and no
 * server, so these settings stay on this device.
 *
 * The same read pattern as the chat store is used (subscribe / snapshot) so the
 * values can be read during rendering without breaking server rendering.
 */

import { DEFAULT_MODEL_ID, isSupportedModel } from "@/lib/ai/models";

export const ACCENTS = [
  { id: "violet", label: "Violet", hex: "#7c6bff" },
  { id: "cyan", label: "Cyan", hex: "#22d3ee" },
  { id: "emerald", label: "Emerald", hex: "#34d399" },
  { id: "amber", label: "Amber", hex: "#f59e0b" },
] as const;

export type AccentId = (typeof ACCENTS)[number]["id"];

export type ThemeId = "dark" | "light";

export interface Settings {
  accent: AccentId;
  theme: ThemeId;
  /** Model id from the allowlist in src/lib/ai/models.ts. */
  model: string;
  reduceMotion: boolean;
  showSuggestions: boolean;
  sidebarCollapsed: boolean;
  /** BCP-47 code for speech to text, or "auto". */
  speechInputLanguage: string;
  /** voiceURI for reading replies aloud, or "auto". */
  speechVoiceURI: string;
}

export const DEFAULT_SETTINGS: Settings = {
  accent: "violet",
  theme: "dark",
  model: DEFAULT_MODEL_ID,
  reduceMotion: false,
  showSuggestions: true,
  sidebarCollapsed: false,
  speechInputLanguage: "auto",
  speechVoiceURI: "auto",
};

const STORAGE_KEY = "sova-ai.settings.v1";
const CHANGE_EVENT = "sova-ai:settings-changed";

let cachedRaw: string | null = null;
let cachedSettings: Settings = DEFAULT_SETTINGS;

function isAccentId(value: unknown): value is AccentId {
  return ACCENTS.some((accent) => accent.id === value);
}

/** Fills in any missing value so older saved data never breaks the app. */
function normalise(value: unknown): Settings {
  if (typeof value !== "object" || value === null) return DEFAULT_SETTINGS;

  const raw = value as Partial<Settings>;

  return {
    accent: isAccentId(raw.accent) ? raw.accent : DEFAULT_SETTINGS.accent,
    theme: raw.theme === "light" ? "light" : DEFAULT_SETTINGS.theme,
    // Guards against a model that was removed from the allowlist later on.
    model:
      typeof raw.model === "string" && isSupportedModel(raw.model)
        ? raw.model
        : DEFAULT_SETTINGS.model,
    reduceMotion:
      typeof raw.reduceMotion === "boolean"
        ? raw.reduceMotion
        : DEFAULT_SETTINGS.reduceMotion,
    showSuggestions:
      typeof raw.showSuggestions === "boolean"
        ? raw.showSuggestions
        : DEFAULT_SETTINGS.showSuggestions,
    sidebarCollapsed:
      typeof raw.sidebarCollapsed === "boolean"
        ? raw.sidebarCollapsed
        : DEFAULT_SETTINGS.sidebarCollapsed,
    speechInputLanguage:
      typeof raw.speechInputLanguage === "string"
        ? raw.speechInputLanguage
        : DEFAULT_SETTINGS.speechInputLanguage,
    speechVoiceURI:
      typeof raw.speechVoiceURI === "string"
        ? raw.speechVoiceURI
        : DEFAULT_SETTINGS.speechVoiceURI,
  };
}

function readRaw(): string | null {
  try {
    return window.localStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
}

function commit(next: Settings): void {
  cachedRaw = null;

  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Storage can be blocked. The setting still applies for this session.
  }

  window.dispatchEvent(new Event(CHANGE_EVENT));
}

export function getSettingsSnapshot(): Settings {
  const raw = readRaw();

  if (raw !== cachedRaw) {
    cachedRaw = raw;

    try {
      cachedSettings = normalise(raw ? JSON.parse(raw) : null);
    } catch {
      cachedSettings = DEFAULT_SETTINGS;
    }
  }

  return cachedSettings;
}

/** Used while rendering on the server, where localStorage does not exist. */
export function getSettingsServerSnapshot(): Settings {
  return DEFAULT_SETTINGS;
}

export function subscribeToSettings(onStoreChange: () => void): () => void {
  window.addEventListener(CHANGE_EVENT, onStoreChange);
  window.addEventListener("storage", onStoreChange);

  return () => {
    window.removeEventListener(CHANGE_EVENT, onStoreChange);
    window.removeEventListener("storage", onStoreChange);
  };
}

export function updateSettings(patch: Partial<Settings>): void {
  commit({ ...getSettingsSnapshot(), ...patch });
}

export function getAccentHex(accent: AccentId): string {
  return ACCENTS.find((item) => item.id === accent)?.hex ?? "#7c6bff";
}