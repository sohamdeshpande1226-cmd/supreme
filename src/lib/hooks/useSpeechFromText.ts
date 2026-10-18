"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isSpeechSynthesisSupported } from "@/lib/speech";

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

      const chosen = voiceURI === "auto" ? undefined : voices.find((v) => v.voiceURI === voiceURI);
      if (chosen) {
        utterance.voice = chosen;
        utterance.lang = chosen.lang;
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

  return useMemo(
    () => ({ isSpeaking, isSupported, speakingId, speak, stop, toggle }),
    [isSpeaking, isSupported, speak, speakingId, stop, toggle],
  );
}