"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  describeSpeechError,
  getSpeechRecognition,
  isSecureContextForSpeech,
  joinSpokenText,
  type SpeechRecognitionLike,
} from "@/lib/speech";

/** Browser capability never changes, so nothing to subscribe to. */
const noopSubscribe = () => () => {};

export type SpeechInputState =
  | "idle"
  | "listening"
  | "unsupported"
  | "insecure"
  | "error";

interface UseSpeechToTextOptions {
  /** Current composer text, used as the base to append to. */
  value: string;
  /** Called with the composer text including whatever has been spoken. */
  onChange: (next: string) => void;
  /** BCP-47 code, or "auto" to let the browser decide. */
  language: string;
  disabled?: boolean;
}

/**
 * Wraps the browser SpeechRecognition API.
 *
 * Results are written straight into the composer as they arrive, so the
 * existing input, auto-resize and send logic all keep working unchanged.
 */
export function useSpeechToText({
  value,
  onChange,
  language,
  disabled = false,
}: UseSpeechToTextOptions) {
  /*
   * Support is a browser capability, so it must be read on the client only.
   * useSyncExternalStore gives us that safely: the server snapshot keeps the
   * button disabled during the initial render, and React updates it to the
   * real value straight after hydration. Checking inside useState would run
   * during server rendering and wrongly bake in "unsupported".
   */
  const isSupported = useSyncExternalStore(
    noopSubscribe,
    () => getSpeechRecognition() !== null,
    () => false,
  );

  const isInsecure = useSyncExternalStore(
    noopSubscribe,
    () => !isSecureContextForSpeech(),
    () => false,
  );

  const [state, setState] = useState<SpeechInputState>("idle");
  const [error, setError] = useState<string | null>(null);

  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  // Text that existed before recording started; speech is appended after it.
  const baseRef = useRef("");
  const finalRef = useRef("");

  // Read the latest language from inside handlers, without touching a ref
  // during render.
  const languageRef = useRef(language);

  useEffect(() => {
    languageRef.current = language;
  }, [language]);

  // Stop any in-flight recognition when the component goes away.
  useEffect(() => {
    return () => {
      recognitionRef.current?.abort();
      recognitionRef.current = null;
    };
  }, []);

  const stop = useCallback(() => {
    recognitionRef.current?.stop();
  }, []);

  const start = useCallback(() => {
    if (disabled) return;

    const constructor = getSpeechRecognition();
    if (!constructor) {
      setState("unsupported");
      return;
    }

    setError(null);

    // Always start from a clean slate.
    recognitionRef.current?.abort();
    baseRef.current = value;
    finalRef.current = "";

    const recognition = new constructor();
    recognition.continuous = false;
    recognition.interimResults = true;
    recognition.maxAlternatives = 1;
    if (languageRef.current !== "auto") {
      recognition.lang = languageRef.current;
    }

    recognition.onstart = () => setState("listening");

    recognition.onresult = (event) => {
      let interim = "";

      for (let index = event.resultIndex; index < event.results.length; index += 1) {
        const result = event.results[index];
        const transcript = result?.[0]?.transcript ?? "";

        if (result?.isFinal) {
          finalRef.current = joinSpokenText(finalRef.current, transcript);
        } else {
          interim = joinSpokenText(interim, transcript);
        }
      }

      onChange(joinSpokenText(baseRef.current, joinSpokenText(finalRef.current, interim)));
    };

    recognition.onerror = (event) => {
      const message = describeSpeechError(event.error);

      if (message) {
        setError(message);
        setState("error");
      }
    };

    recognition.onend = () => {
      // Keep whatever was recognised, even if it ended without a final chunk.
      onChange(joinSpokenText(baseRef.current, finalRef.current));
      setState((current) => (current === "error" ? current : "idle"));
    };

    recognitionRef.current = recognition;

    try {
      recognition.start();
    } catch {
      setError("Voice input could not be started.");
      setState("error");
    }
  }, [disabled, onChange, value]);

  const isListening = state === "listening";

  const toggle = useCallback(() => {
    if (isListening) stop();
    else start();
  }, [isListening, start, stop]);

  return {
    isListening,
    isSupported,
    isInsecure,
    error,
    start,
    stop,
    toggle,
  };
}