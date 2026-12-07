/**
 * Regression guards for sidebar keyboard accessibility (Task 27,
 * findings 2 and 8).
 *
 * Bug 1 (finding 2): the closed mobile drawer stayed in the tab order and
 * stayed in the accessibility tree - a keyboard user could tab into an
 * off-canvas panel, and under the Creator Studio modal the shell behind it
 * was still reachable.
 * Bug 2 (finding 8): the drawer had no Escape handler, so the only ways to
 * close it were the backdrop, the X and picking a chat.
 *
 * This project ships no DOM test library by design, so - like
 * voice-mode-wiring.test.ts - these are SOURCE-CONTRACT tests reading the
 * components. They assert the shape of the code, not runtime behaviour;
 * live behaviour is verified manually in the browser pass.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const SIDEBAR_URL = new URL("../src/components/chat/Sidebar.tsx", import.meta.url);
const CHAT_APP_URL = new URL("../src/components/chat/ChatApp.tsx", import.meta.url);

const sidebar = readFileSync(SIDEBAR_URL, "utf8");
const chatApp = readFileSync(CHAT_APP_URL, "utf8");

test("closed drawer is inert below lg; the docked lg column never is", () => {
  // inert follows BOTH the open state and the layout: an overlay that is
  // closed leaves the tab order, the docked column stays interactive.
  assert.ok(
    sidebar.includes("inert={forceInert || (!isOpen && !isWide)}"),
    "the aside must be inert when closed in overlay mode",
  );

  // The breakpoint watcher matches Tailwind's default lg (1024px) - the
  // same value the drawer's lg: classes are built from.
  assert.ok(sidebar.includes('window.matchMedia("(min-width: 1024px)")'));
  assert.ok(sidebar.includes('query.addEventListener("change", update)'));
  assert.ok(sidebar.includes("const [isWide, setIsWide] = useState(false)"));
});

test("the app shell is inert behind the Creator Studio modal", () => {
  // The drawer...
  assert.ok(
    chatApp.includes("forceInert={isCreatorStudioOpen}"),
    "the modal must force the drawer inert regardless of drawer state",
  );
  // ...and the header/conversation/composer column it sits next to. The
  // studio renders as a sibling of this column, so it stays interactive.
  assert.ok(
    chatApp.includes('flex-col" inert={isCreatorStudioOpen}'),
    "the background column must be inert while the modal is open",
  );
});

test("Escape closes the open drawer and hands focus back to the toggle", () => {
  const asideStart = sidebar.indexOf("<aside");
  assert.notEqual(asideStart, -1);
  // The handler lives on the aside itself, so it only fires while focus is
  // inside the drawer - it cannot race the modal dialogs' own Escape.
  const asideSlice = sidebar.slice(asideStart, asideStart + 1600);

  assert.match(asideSlice, /onKeyDown=\{\(event\) => \{/, "the aside needs a keydown handler");
  assert.match(asideSlice, /event\.key !== "Escape"/);
  assert.match(asideSlice, /!isOpen/, "Escape must be ignored while the drawer is closed");
  assert.match(
    asideSlice,
    /document\.querySelector\('\[aria-modal="true"\]'\)/,
    "a modal dialog above the drawer owns Escape instead",
  );
  assert.match(asideSlice, /closeDrawer\(\)/, "Escape must close through closeDrawer");
});

test("every close path funnels through closeDrawer with focus restoration", () => {
  assert.ok(sidebar.includes("function closeDrawer()"));

  // Focus restoration: only when focus was inside the drawer, and only
  // onto the header toggle that opened it.
  assert.ok(sidebar.includes("contains(document.activeElement)"));
  assert.ok(sidebar.includes("triggerRef.current?.focus()"));

  // Backdrop and the X pass the function directly...
  const direct = sidebar.match(/onClick=\{closeDrawer\}/g) ?? [];
  assert.equal(direct.length, 2, "backdrop and close button must use closeDrawer");

  // ...and New Chat, chat selection and Escape call it.
  const calls = sidebar.match(/closeDrawer\(\)/g) ?? [];
  assert.ok(
    calls.length >= 4,
    `expected closeDrawer on every close path, found ${calls.length}`,
  );

  // The drawer receives its focus target from the app shell.
  assert.ok(chatApp.includes("triggerRef={sidebarButtonRef}"));
  assert.ok(chatApp.includes("const sidebarButtonRef = useRef<HTMLButtonElement>(null)"));
});
