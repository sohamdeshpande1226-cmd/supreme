/**
 * Regression guards for Creator Studio dialog accessibility (Task 27,
 * findings 3, 5 and 7).
 *
 * Finding 3: the dialog had no focus trap (Tab walked into the page behind
 * the aria-modal) and no focus restoration on close (focus was dropped on
 * <body> when the studio unmounted).
 * Finding 5: the header title truncated ("CREATO...") at 320px and 390px
 * because the header used equal grid thirds.
 * Finding 7: the Live badge's accent text measured 4.41:1 on its own
 * tinted background (3.46:1 in the light theme) - below WCAG AA.
 *
 * No DOM test library by design: these are SOURCE-CONTRACT tests plus one
 * pure WCAG contrast computation over the design tokens in globals.css.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const STUDIO_URL = new URL("../src/components/studio/CreatorStudio.tsx", import.meta.url);
const CHAT_APP_URL = new URL("../src/components/chat/ChatApp.tsx", import.meta.url);
const LOGO_MENU_URL = new URL("../src/components/brand/LogoMenu.tsx", import.meta.url);
const APP_HEADER_URL = new URL("../src/components/chat/AppHeader.tsx", import.meta.url);
const SCHEDULER_LOGIC_URL = new URL(
  "../src/components/studio/schedulerLogic.ts",
  import.meta.url,
);
const GLOBALS_URL = new URL("../src/app/globals.css", import.meta.url);

const studio = readFileSync(STUDIO_URL, "utf8");
const chatApp = readFileSync(CHAT_APP_URL, "utf8");
const logoMenu = readFileSync(LOGO_MENU_URL, "utf8");
const appHeader = readFileSync(APP_HEADER_URL, "utf8");
const schedulerLogic = readFileSync(SCHEDULER_LOGIC_URL, "utf8");
const globals = readFileSync(GLOBALS_URL, "utf8");

/* --- finding 3: focus trap ------------------------------------------------- */

test("Tab and Shift+Tab are trapped inside the studio dialog", () => {
  // The keydown handler sits on the dialog ROOT, so it catches keys from
  // the header buttons as well as from the view.
  const rootAt = studio.indexOf("ref={dialogRef}");
  assert.notEqual(rootAt, -1, "the dialog root needs a ref");
  const rootSlice = studio.slice(rootAt, rootAt + 400);
  assert.match(rootSlice, /role="dialog"/);
  assert.match(rootSlice, /aria-modal="true"/);
  assert.match(rootSlice, /onKeyDown=\{handleKeyDown\}/, "handler must be on the root");

  // Trap mechanics: collect visible focusables, preventDefault, wrap both
  // directions, and pull focus back in if it somehow sits outside.
  assert.ok(studio.includes('if (event.key !== "Tab") return;'));
  assert.ok(studio.includes("querySelectorAll<HTMLElement>"));
  assert.ok(studio.includes("getClientRects().length > 0"), "only visible controls count");
  assert.ok(studio.includes("event.preventDefault()"));
  assert.ok(studio.includes("last.focus()") && studio.includes("first.focus()"));
  assert.ok(studio.includes("root.contains(active)"), "outside focus must be pulled back");
});

test("Escape inside the studio never leaks to the app shell", () => {
  // stopPropagation keeps document-level listeners (drawer, menus) from
  // reacting to a key pressed inside the modal.
  const escapeAt = studio.indexOf('event.key === "Escape"');
  assert.notEqual(escapeAt, -1);
  const escapeSlice = studio.slice(escapeAt, escapeAt + 700);
  assert.match(escapeSlice, /event\.stopPropagation\(\)/);
  // Step-back behaviour preserved: tool -> dashboard -> close.
  assert.match(escapeSlice, /setActiveToolId\(null\)/);
  assert.match(escapeSlice, /onClose\(\)/);
});

/* --- finding 3: focus restoration ------------------------------------------ */

test("closing the studio returns focus to the logo menu button", () => {
  // The app shell owns the trigger ref and refocuses it in an effect after
  // the close commits (the header column is inert while the studio is
  // open, so focus cannot move during the handler itself).
  assert.ok(chatApp.includes("const studioButtonRef = useRef<HTMLButtonElement>(null)"));
  assert.ok(chatApp.includes("studioButtonRef.current?.focus()"));
  assert.ok(chatApp.includes("studioWasOpenRef"), "must only restore after a real open->close");
  assert.ok(
    chatApp.includes("if (!studioWasOpenRef.current) return;"),
    "the first render must not steal focus",
  );
  assert.ok(chatApp.includes("studioButtonRef={studioButtonRef}"));

  // Plumbing: ChatApp -> AppHeader (prop declared + forwarded) -> LogoMenu.
  assert.ok(appHeader.includes("studioButtonRef: React.RefObject<HTMLButtonElement | null>"));
  assert.ok(appHeader.includes("buttonRef={studioButtonRef}"));
  assert.ok(logoMenu.includes("buttonRef: React.RefObject<HTMLButtonElement | null>"));
  assert.ok(logoMenu.includes("ref={buttonRef}"));
});

/* --- finding 5: header title truncation ------------------------------------- */

test("studio header gives the title the remaining width, not a third", () => {
  // Side tracks hug their content; only the centre takes the slack. With
  // equal thirds the title had ~93px at 320px and clipped.
  assert.ok(studio.includes("grid-cols-[auto_1fr_auto]"));
  // Equal thirds are the bug; prefixed variants (xl:grid-cols-3 on the
  // tool grid) are fine, so match only a bare, un-prefixed declaration.
  assert.ok(
    !/(?:^|[\s"'`])grid-cols-3/.test(studio),
    "the header must not use equal thirds",
  );
  // The empty left track mirrors the close button so the title stays
  // optically centred on the dashboard view.
  assert.ok(studio.includes("flex min-w-10 justify-start"));
  // And the centre keeps its min-width floor so the title can never
  // overflow its track.
  assert.ok(studio.includes("flex min-w-0 items-center justify-center"));
});

/* --- finding 7: badge contrast ---------------------------------------------- */

test("accent-tinted small badges use ink, not the accent, for text", () => {
  assert.ok(studio.includes("bg-accent/10 text-ink"), "Live badge must be ink");
  assert.ok(!studio.includes("bg-accent/10 text-accent"), "accent text is the failure");
  assert.ok(schedulerLogic.includes("bg-accent/10 text-ink"), "Published badge too");
  assert.ok(!schedulerLogic.includes("bg-accent/10 text-accent"));
});

/**
 * WCAG 2.1 relative luminance / contrast ratio, straight from the spec.
 * Numbers are sRGB (0-255); the blend uses browser-style non-linear
 * compositing, which is how the 4.41:1 audit measurement was produced.
 */
function parseHex(hex: string): [number, number, number] {
  return [
    Number.parseInt(hex.slice(1, 3), 16),
    Number.parseInt(hex.slice(3, 5), 16),
    Number.parseInt(hex.slice(5, 7), 16),
  ];
}

function blend(fg: string, alpha: number, bg: string): string {
  const f = parseHex(fg);
  const b = parseHex(bg);
  const mix = f.map((channel, index) => Math.round(channel * alpha + b[index] * (1 - alpha)));
  return `#${mix.map((channel) => channel.toString(16).padStart(2, "0")).join("")}`;
}

function luminance(hex: string): number {
  const channels = parseHex(hex).map((value) => {
    const c = value / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function contrast(fg: string, bg: string): number {
  const a = luminance(fg);
  const b = luminance(bg);
  const [light, dark] = a > b ? [a, b] : [b, a];
  return (light + 0.05) / (dark + 0.05);
}

function token(block: string, name: string): string {
  const match = block.match(new RegExp(`${name}:\\s*(#[0-9a-f]{6})`, "i"));
  assert.ok(match, `expected ${name} in globals.css`);
  return match[1];
}

test("the tinted accent background clears WCAG AA with ink in both themes", () => {
  const darkBlock = globals.slice(
    globals.indexOf("@theme {"),
    globals.indexOf('[data-theme="light"]'),
  );
  const lightBlock = globals.slice(
    globals.indexOf('[data-theme="light"]'),
    globals.indexOf("html {"),
  );

  const accent = token(darkBlock, "--color-accent"); // not overridden by theme
  const darkSurface = token(darkBlock, "--color-surface");
  const lightSurface = token(lightBlock, "--color-surface");
  const darkInk = token(darkBlock, "--color-ink");
  const lightInk = token(lightBlock, "--color-ink");

  // The badge sits on a card: bg-accent/10 composited over the surface.
  const darkBadgeBg = blend(accent, 0.1, darkSurface);
  const lightBadgeBg = blend(accent, 0.1, lightSurface);

  // The audit measured this exact pair at 4.41:1 - assert the regression
  // would still be caught if accent text ever came back.
  assert.ok(
    contrast(accent, darkBadgeBg) < 4.5,
    "accent text on the tint is the known-failing pair",
  );

  const darkRatio = contrast(darkInk, darkBadgeBg);
  const lightRatio = contrast(lightInk, lightBadgeBg);
  assert.ok(darkRatio >= 4.5, `dark theme badge text: ${darkRatio.toFixed(2)}:1`);
  assert.ok(lightRatio >= 4.5, `light theme badge text: ${lightRatio.toFixed(2)}:1`);
});
