"use client";

import { useEffect, useRef } from "react";
import { CloseIcon } from "@/components/icons";
import { useSpeechVoices } from "@/lib/hooks/useSpeechFromText";
import { SPEECH_INPUT_LANGUAGES } from "@/lib/speech";
import {
  ACCENTS,
  getAccentHex,
  updateSettings,
  type AccentId,
  type Settings,
} from "@/lib/settings";
import { cn } from "@/lib/utils";

interface SettingsPanelProps {
  isOpen: boolean;
  settings: Settings;
  onClose: () => void;
}

export function SettingsPanel({ isOpen, settings, onClose }: SettingsPanelProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const voices = useSpeechVoices();

  // Move focus into the dialog so keyboard and screen-reader users land here.
  useEffect(() => {
    if (!isOpen) return;
    panelRef.current?.focus();
  }, [isOpen]);

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 flex justify-end">
      <div
        onClick={onClose}
        aria-hidden="true"
        className="absolute inset-0 bg-black/60 backdrop-blur-sm"
      />

      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-title"
        tabIndex={-1}
        onKeyDown={(event) => {
          if (event.key === "Escape") onClose();
        }}
        className="relative flex h-full w-full max-w-sm flex-col border-l border-line bg-surface shadow-2xl outline-none"
      >
        <div className="flex items-center justify-between border-b border-line px-5 py-4">
          <h2 id="settings-title" className="text-sm font-semibold text-ink">
            Settings
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close settings"
            className="rounded-lg p-1.5 text-muted transition-colors hover:bg-elevated hover:text-ink"
          >
            <CloseIcon />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-5 py-6">
          <section>
            <h3 className="text-[11px] font-medium tracking-wider text-muted/80 uppercase">
              Appearance
            </h3>

            <div className="mt-3 flex gap-1 rounded-xl border border-line bg-surface p-1">
              {(["dark", "light"] as const).map((theme) => (
                <button
                  key={theme}
                  type="button"
                  onClick={() => updateSettings({ theme })}
                  aria-pressed={settings.theme === theme}
                  className={cn(
                    "flex-1 rounded-lg px-3 py-1.5 text-[13px] capitalize transition-colors",
                    settings.theme === theme
                      ? "bg-elevated text-ink"
                      : "text-muted hover:text-ink",
                  )}
                >
                  {theme}
                </button>
              ))}
            </div>

            <p className="mt-3 text-xs text-muted/90">
              Accent colour used across buttons, links and highlights.
            </p>

            <div className="mt-3 flex flex-wrap gap-2">
              {ACCENTS.map((accent) => {
                const isActive = settings.accent === accent.id;

                return (
                  <button
                    key={accent.id}
                    type="button"
                    onClick={() => updateSettings({ accent: accent.id as AccentId })}
                    aria-pressed={isActive}
                    aria-label={`${accent.label} accent`}
                    title={accent.label}
                    className={cn(
                      "flex size-9 items-center justify-center rounded-lg border transition-all",
                      isActive
                        ? "border-ink scale-105"
                        : "border-line hover:scale-105 hover:border-muted",
                    )}
                    style={{ backgroundColor: accent.hex }}
                  />
                );
              })}
            </div>
          </section>

          <section className="mt-8">
            <h3 className="text-[11px] font-medium tracking-wider text-muted/80 uppercase">
              Comfort
            </h3>

            <label className="mt-3 flex cursor-pointer items-center justify-between gap-4">
              <span>
                <span className="block text-sm text-ink">Reduce motion</span>
                <span className="block text-xs text-muted/90">
                  Turns off sliding and pulsing animations.
                </span>
              </span>
              <input
                type="checkbox"
                checked={settings.reduceMotion}
                onChange={(event) => updateSettings({ reduceMotion: event.target.checked })}
                className="size-4 shrink-0 accent-[var(--color-accent)]"
              />
            </label>

            <label className="mt-4 flex cursor-pointer items-center justify-between gap-4">
              <span>
                <span className="block text-sm text-ink">Show example prompts</span>
                <span className="block text-xs text-muted/90">
                  Displays suggestion cards on the welcome screen.
                </span>
              </span>
              <input
                type="checkbox"
                checked={settings.showSuggestions}
                onChange={(event) => updateSettings({ showSuggestions: event.target.checked })}
                className="size-4 shrink-0 accent-[var(--color-accent)]"
              />
            </label>
          </section>

          <section className="mt-8">
            <h3 className="text-[11px] font-medium tracking-wider text-muted/80 uppercase">
              Voice
            </h3>
            <p className="mt-1 text-xs text-muted/90">
              Uses your browser&apos;s built-in speech tools. No extra cost, and nothing is
              sent to us.
            </p>

            <label className="mt-3 block">
              <span className="block text-sm text-ink">Spoken input language</span>
              <select
                value={settings.speechInputLanguage}
                onChange={(event) =>
                  updateSettings({ speechInputLanguage: event.target.value })
                }
                className="mt-1.5 w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm text-ink outline-none"
              >
                {SPEECH_INPUT_LANGUAGES.map((language) => (
                  <option key={language.code} value={language.code}>
                    {language.label}
                  </option>
                ))}
              </select>
            </label>

            <label className="mt-4 block">
              <span className="block text-sm text-ink">Voice for replies</span>
              <select
                value={settings.speechVoiceURI}
                onChange={(event) => updateSettings({ speechVoiceURI: event.target.value })}
                className="mt-1.5 w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm text-ink outline-none"
              >
                <option value="auto">Auto (browser default)</option>
                {voices.map((voice) => (
                  <option key={voice.voiceURI} value={voice.voiceURI}>
                    {voice.name} ({voice.lang})
                  </option>
                ))}
              </select>
              {voices.length === 0 && (
                <span className="mt-1 block text-[11px] text-muted/90">
                  This browser did not report any installed voices.
                </span>
              )}
            </label>
          </section>

          <section className="mt-8">
            <h3 className="text-[11px] font-medium tracking-wider text-muted/80 uppercase">
              About
            </h3>
            <p className="mt-2 text-xs leading-relaxed text-muted/90">
              Supreme AI uses Google Gemini. Chats are stored only in this browser and are sent to
              the Gemini API only when you send a message.
            </p>
            <p className="mt-3 text-xs text-muted/90">
              Accent in use: {getAccentHex(settings.accent)}
            </p>
          </section>
        </div>
      </div>
    </div>
  );
}