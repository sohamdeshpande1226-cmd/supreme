/**
 * Regression guards for Voice Mode dialog accessibility.
 *
 * Bug: the Voice Mode dialog announced role="dialog" / aria-modal="true"
 * but had no Escape handler, no initial focus and no tabIndex, so keyboard
 * users could not dismiss it with Escape and screen-reader users were not
 * moved into it. SettingsPanel and CreatorStudio already solved this with
 * (1) a ref + tabIndex={-1} on the dialog element, (2) an Escape -> onClose
 * keydown on that element and (3) a focus() effect that runs on open.
 *
 * This project ships no DOM test library by design, so - like
 * voice-mode-wiring.test.ts - these are SOURCE-CONTRACT tests pinning the
 * exact wiring. They assert the shape of the code, not runtime behaviour.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const VOICE_MODE_URL = new URL("../src/components/chat/VoiceMode.tsx", import.meta.url);
const source = readFileSync(VOICE_MODE_URL, "utf8");

/** Index of the early return that ends the component's render setup. */
const EARLY_RETURN = source.indexOf("if (!isOpen) return null;");

test("voice dialog: React hooks are imported", () => {
  assert.match(source, /import \{ useEffect, useRef \} from "react";/);
});

test("voice dialog: hooks are declared BEFORE the early return (stable hook order)", () => {
  const useRefAt = source.indexOf("useRef<HTMLDivElement>(null)");
  const useEffectAt = source.indexOf("useEffect(() => {");

  assert.ok(EARLY_RETURN > 0, "expected to find the early return");
  assert.ok(useRefAt > 0 && useRefAt < EARLY_RETURN, "useRef must precede the early return");
  assert.ok(useEffectAt > 0 && useEffectAt < EARLY_RETURN, "useEffect must precede the early return");
});

test("voice dialog: focus moves into the dialog when it opens", () => {
  const effect = source.slice(
    source.indexOf("useEffect(() => {"),
    source.indexOf("if (!isOpen) return null;"),
  );

  assert.match(effect, /if \(!isOpen\) return;/, "the effect must be guarded on isOpen");
  assert.match(effect, /dialogRef\.current\?\.focus\(\)/, "the dialog ref must receive focus");
});

test("voice dialog: the dialog element carries the a11y wiring", () => {
  // The dialog element: ref, role, aria-modal, tabIndex and the class list.
  const dialogElement = source.slice(
    source.indexOf('role="dialog"') - 120,
    source.indexOf('role="dialog"') + 400,
  );

  assert.match(dialogElement, /ref=\{dialogRef\}/, "the dialog must hold the ref");
  assert.match(dialogElement, /aria-modal="true"/);
  assert.match(dialogElement, /tabIndex=\{-1\}/, "focusable container for initial focus");
});

test("voice dialog: Escape closes the panel", () => {
  const dialogElement = source.slice(
    source.indexOf('role="dialog"') - 120,
    source.indexOf('role="dialog"') + 400,
  );

  assert.match(
    dialogElement,
    /onKeyDown=\{\(event\) => \{\s*if \(event\.key === "Escape"\) onClose\(\);\s*\}\}/,
    "Escape on the dialog must call onClose - same contract as SettingsPanel",
  );
});
