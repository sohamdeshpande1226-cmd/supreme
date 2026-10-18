"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { findVoiceForText, isSpeechSynthesisSupported } from "@/lib/speech";

/** Loads the browser's voice list, which arrives asynchronously in Chrome. */
export function useSpeechVoices(): SpeechSynthesisVoice[] {
  // Lazy initial value avoids a setState inside an effect on first render.
  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>(() => {
    if (typeof window === "undefined" || !isSpeechSynthesisSupported()) return [];
    return window.speechSynthesis.getVoices();
  });

  useEffect(() => {
    if (!isSpeechSynthesisSupported()) return;

    const synthesis = window.speechSynthesis;

    const refresh = () => setVoices(synthesis.getVoices());

    // Chrome and Edge populate the list after first paint.
    synthesis.addEventListener("voiceschanged", refresh);
    refresh();

    return () => synthesis.removeEventListener("voiceschanged", refresh);
  }, []);

  return voices;
}

interface UseSpeechOptions {
  /** voiceURI to read with, or "auto" to let the browser choose. */
  voiceURI: string;
}

interface UseSpeechReturn {
  isSpeaking: boolean;
  isSupported: boolean;
  /** id of whatever is currently being read, so only one button lights up. */
  speakingId: string | null;
  speak: (id: string, text: string) => void;
  stop: () => void;
  toggle: (id: string, text: string) => void;
  /**
   * Set when the last `speak` call had no installed voice able to read the
   * text, for example no Hindi voice on a machine that only has English ones.
   * The UI shows this instead of pretending the reply was spoken.
   */
  unavailableReason: string | null;
  /** Clears `unavailableReason` once it has been shown. */
  clearUnavailable: () => void;
}

/**
 * Wraps the browser speechSynthesis API.
 *
 * Only one reply can be read at a time: starting a new one stops the current
 * utterance, which keeps the audio from overlapping.
 */
export function useSpeechSynthesisUtterance({
  voiceURI,
}: UseSpeechOptions): UseSpeechReturn {
  const [isSpeaking, setIsSpeaking] = useState(false);
  const [speakingId, setSpeakingId] = useState<string | null>(null);
  const [unavailableReason, setUnavailableReason] = useState<string | null>(null);
  const isSupported = isSpeechSynthesisSupported();

  const voices = useSpeechVoices();

  // Long answers are cut off by Chrome after roughly 15 seconds unless the
  // utterance is nudged, so keep it alive while it plays.
  const keepAliveRef = useRef<number | null>(null);

  const stop = useCallback(() => {
    if (!isSpeechSynthesisSupported()) return;

    window.speechSynthesis.cancel();

    if (keepAliveRef.current !== null) {
      window.clearInterval(keepAliveRef.current);
      keepAliveRef.current = null;
    }

    setIsSpeaking(false);
    setSpeakingId(null);
  }, []);

  // Stop reading if the component unmounts or the page goes away.
  useEffect(() => {
    const handleUnmount = () => stop();

    window.addEventListener("beforeunload", handleUnmount);

    return () => {
      window.removeEventListener("beforeunload", handleUnmount);
      handleUnmount();
    };
  }, [stop]);

  const speak = useCallback(
    (id: string, text: string) => {
      if (!isSupported || !text.trim()) return;

      // Only one voice at a time.
      window.speechSynthesis.cancel();
      if (keepAliveRef.current !== null) window.clearInterval(keepAliveRef.current);

      const utterance = new SpeechSynthesisUtterance(text);

      // A user-picked voice wins. Otherwise match the voice to the script of
      // the text, so Hindi is not read by an English voice (which is silent).
      const picked = voiceURI === "auto" ? undefined : voices.find((v) => v.voiceURI === voiceURI);

      if (picked) {
        utterance.voice = picked;
        utterance.lang = picked.lang;
        setUnavailableReason(null);
      } else {
        const match = findVoiceForText(text, voices);

        if (match.voice) {
          utterance.voice = match.voice;
          utterance.lang = match.voice.lang;
          setUnavailableReason(null);
        } else {
          // No voice for this script. Say so plainly instead of speaking noise.
          utterance.lang = match.script === "han" ? "zh-CN" : "";
          setUnavailableReason(
            match.installed
              ? null
              : `This device has no ${match.missingLabel} voice installed, so that reply cannot be read aloud.`,
          );
        }
      }

      const finish = () => {
        if (keepAliveRef.current !== null) {
          window.clearInterval(keepAliveRef.current);
          keepAliveRef.current = null;
        }
        setIsSpeaking(false);
        setSpeakingId((current) => (current === id ? null : current));
      };

      utterance.onend = finish;
      utterance.onerror = finish;

      setSpeakingId(id);
      setIsSpeaking(true);

      window.speechSynthesis.speak(utterance);

      keepAliveRef.current = window.setInterval(() => {
        if (!window.speechSynthesis.speaking) {
          if (keepAliveRef.current !== null) window.clearInterval(keepAliveRef.current);
          keepAliveRef.current = null;
          return;
        }

        window.speechSynthesis.pause();
        window.speechSynthesis.resume();
      }, 10_000);
    },
    [isSupported, voices, voiceURI],
  );

  const toggle = useCallback(
    (id: string, text: string) => {
      if (speakingId === id) stop();
      else speak(id, text);
    },
    [speak, speakingId, stop],
  );

  const clearUnavailable = useCallback(() => setUnavailableReason(null), []);

  return useMemo(
    () => ({
      isSpeaking,
      isSupported,
      speakingId,
      speak,
      stop,
      toggle,
      unavailableReason,
      clearUnavailable,
    }),
    [
      clearUnavailable,
      isSpeaking,
      isSupported,
      speak,
      speakingId,
      stop,
      toggle,
      unavailableReason,
    ],
  );
}