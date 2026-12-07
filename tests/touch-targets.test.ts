/**
 * Regression guards for touch-target sizing (Task 27, finding 6).
 *
 * The audit measured interactive controls between 30px and 38px. Every
 * listed control is now at least 40px in at least one dimension - well
 * above the WCAG 2.2 AA floor of 24px - while keeping the compact header
 * design. These are SOURCE-CONTRACT tests: they pin the class on the exact
 * element the audit measured, by anchoring on the element's accessible
 * name.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

function read(url: URL): string {
  return readFileSync(url, "utf8");
}

/**
 * Returns the source around an anchor: enough before it to include the
 * element's className block (attributes sit between the class and the
 * accessible name) and enough after to include the rest of the element.
 */
function region(source: string, anchor: string, span = 600): string {
  const at = source.indexOf(anchor);
  assert.notEqual(at, -1, `anchor not found: ${anchor}`);
  return source.slice(Math.max(0, at - 700), at + span);
}

const header = read(new URL("../src/components/chat/AppHeader.tsx", import.meta.url));
const logoMenu = read(new URL("../src/components/brand/LogoMenu.tsx", import.meta.url));
const sidebar = read(new URL("../src/components/chat/Sidebar.tsx", import.meta.url));
const studio = read(new URL("../src/components/studio/CreatorStudio.tsx", import.meta.url));
const authCard = read(new URL("../src/components/auth/AuthCard.tsx", import.meta.url));

test("header controls are at least 40px", () => {
  // Open sidebar (was 36px), theme (was 36px), settings (was 36px).
  for (const anchor of [
    'aria-label="Open sidebar"',
    '"Switch to light theme"',
    'title="Settings"',
  ]) {
    const slice = region(header, anchor);
    assert.match(slice, /size-10/, `${anchor} must be size-10 (40px)`);
    assert.ok(!slice.includes("size-9"), `${anchor} must not stay at size-9 (36px)`);
  }

  // Get Plugins (was 33px tall).
  const plugins = region(header, 'aria-label="Get Plugins"');
  assert.match(plugins, /py-2\.5/, "Get Plugins must be py-2.5 (~41px)");
});

test("logo menu trigger is at least 40px", () => {
  // Supplied mark / menu trigger (was 36px).
  const logo = region(logoMenu, 'aria-label="Supreme AI menu"');
  assert.match(logo, /size-10/, "logo button must be size-10 (40px)");
  assert.ok(!logo.includes("size-9"));
});

test("sidebar controls are at least 40px", () => {
  // Close menu (was 30px) and Collapse sidebar (was 30px on desktop).
  for (const anchor of ['aria-label="Close menu"', 'aria-label="Collapse sidebar"']) {
    const slice = region(sidebar, anchor);
    assert.match(slice, /size-10/, `${anchor} must be size-10 (40px)`);
  }

  // Search field (was 38px) and Settings row (was 36px).
  const search = region(sidebar, 'aria-label="Search chats"');
  assert.match(search, /py-2\.5/, "search field must be py-2.5 (~41px)");

  const settings = region(sidebar, "onClick={onOpenSettings}");
  assert.match(settings, /py-2\.5/, "settings row must be py-2.5 (~41px)");
});

test("studio header controls are at least 40px", () => {
  // Close (was 36px) and the back pill (was 33px tall).
  const close = region(studio, 'aria-label="Close Creator Studio"');
  assert.match(close, /size-10/, "studio close must be size-10 (40px)");
  assert.ok(!close.includes("size-9"));

  const back = region(studio, 'aria-label="Back to Creator Studio"');
  assert.match(back, /py-2\.5/, "back pill must be py-2.5 (~41px)");
});

test("the new Google sign-in button meets the 44px guidance", () => {
  const button = region(authCard, "aria-busy");
  assert.match(button, /min-h-11/, "primary auth CTA must be at least 44px");
  assert.match(button, /w-full/, "and stretch across the card");
});
