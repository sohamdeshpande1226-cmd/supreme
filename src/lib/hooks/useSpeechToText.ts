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

/**
 * How many consecutive silent restarts are tolerated before hands-free mode
 * gives up. Without this, a device with no working microphone would restart
 * recognition forever.
 */
const MAX_SILENT_RESTARTS = 6;

/** Short pause before reopening the microphone after Chrome closes it. */
const RESTART_DELAY_MS = 250;

interface UseSpeechToTextOptions {
  /** Current composer text, used as the base to append to. */
  value: string;
  /** Called with the composer text including whatever has been spoken. */
  onChange: (next: string) => void;
  /** BCP-47 code, or "auto" to let the browser decide. */
  language: string;
  disabled?: boolean;
  /**
   * Hands-free mode. Keeps listening across the silence gaps Chrome inserts,
   * so the user does not have to press the microphone for every sentence.
   */
  continuous?: boolean;
  /** Fired whenever new speech is recognised, even while the AI is talking. */
  onSpeechDetected?: () => void;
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
  continuous = false,
  onSpeechDetected,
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

  /**
   * Hands-free bookkeeping.
   *
   * `keepAliveRef` is the USER'S INTENT to keep listening, as opposed to what
   * the browser currently has open. Chrome ends a continuous session on its own
   * after a silence, so intent is what lets the hook restart it, and clearing
   * it is what makes an explicit stop actually stop.
   */
  const keepAliveRef = useRef(false);
  /** Consecutive restarts that produced no speech, used to avoid a loop. */
  const silentRestartsRef = useRef(0);
  const restartTimerRef = useRef<number | null>(null);
  const disabledRef = useRef(disabled);
  const onSpeechDetectedRef = useRef(onSpeechDetected);
  /** Last string handed to onChange, so ending does not re-send it. */
  const deliveredRef = useRef("");
  /** Lets the restart timer call the newest version of start(). */
  const startRef = useRef<() => void>(() => {});

  useEffect(() => {
    disabledRef.current = disabled;
  }, [disabled]);

  useEffect(() => {
    onSpeechDetectedRef.current = onSpeechDetected;
  }, [onSpeechDetected]);

  function clearRestartTimer() {
    if (restartTimerRef.current !== null) {
      window.clearTimeout(restartTimerRef.current);
      restartTimerRef.current = null;
    }
  }

  // Stop any in-flight recognition when the component goes away.
  useEffect(() => {
    return () => {
      keepAliveRef.current = false;
      clearRestartTimer();
      recognitionRef.current?.abort();
      recognitionRef.current = null;
    };
  }, []);

  const stop = useCallback(() => {
    // Clear intent first, otherwise the restart logic below would undo this.
    keepAliveRef.current = false;
    clearRestartTimer();
    recognitionRef.current?.stop();
  }, []);

  const start = useCallback(() => {
    if (disabledRef.current) return;

    const constructor = getSpeechRecognition();
    if (!constructor) {
      setState("unsupported");
      return;
    }

    setError(null);

    // Always start from a clean slate.
    clearRestartTimer();
    recognitionRef.current?.abort();
    baseRef.current = value;
    finalRef.current = "";
    deliveredRef.current = value;
    silentRestartsRef.current = 0;
    keepAliveRef.current = continuous;

    const recognition = new constructor();
    // Chrome closes a session after a silence gap. continuous + restarting in
    // onend is what makes hands-free listening possible at all.
    recognition.continuous = continuous;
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

        if (!transcript.trim()) continue;

        if (result?.isFinal) {
          finalRef.current = joinSpokenText(finalRef.current, transcript);
        } else {
          interim = joinSpokenText(interim, transcript);
        }
      }

      const heard = joinSpokenText(interim, "");
      if (heard) {
        // Real speech arrived, so a restart streak is broken.
        silentRestartsRef.current = 0;
        onSpeechDetectedRef.current?.();
      }

      const next = joinSpokenText(baseRef.current, joinSpokenText(finalRef.current, interim));
      deliveredRef.current = next;
      onChange(next);
    };

    recognition.onerror = (event) => {
      const message = describeSpeechError(event.error);

      if (message) {
        setError(message);
        setState("error");
      }
    };

    recognition.onend = () => {
      // Settle the text, but only if onresult has not already delivered it,
      // otherwise typing while listening gets wiped a second time.
      const settled = joinSpokenText(baseRef.current, finalRef.current);
      if (settled !== deliveredRef.current) {
        deliveredRef.current = settled;
        onChange(settled);
      }

      setState((current) => (current === "error" ? current : "idle"));

      if (!keepAliveRef.current || disabledRef.current) {
        keepAliveRef.current = false;
        return;
      }

      // Restart for hands-free. Bail out after several silent attempts so a
      // device with no working microphone cannot spin this loop forever.
      if (silentRestartsRef.current >= MAX_SILENT_RESTARTS) {
        keepAliveRef.current = false;
        setError(
          "Hands-free listening paused after a long silence. Tap the microphone to continue.",
        );
        return;
      }

      silentRestartsRef.current += 1;
      restartTimerRef.current = window.setTimeout(() => {
        restartTimerRef.current = null;
        if (keepAliveRef.current) startRef.current();
      }, RESTART_DELAY_MS);
    };

    recognitionRef.current = recognition;

    try {
      recognition.start();
    } catch {
      setError("Voice input could not be started.");
      setState("error");
    }
  }, [continuous, onChange, value]);

  // Keep the restart timer pointed at the newest start().
  useEffect(() => {
    startRef.current = start;
  }, [start]);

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