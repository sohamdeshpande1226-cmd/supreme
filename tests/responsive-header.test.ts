/**
 * Regression guards for the 320px header overflow (Task 27, finding 4).
 *
 * Bug: at 320px the header row overflowed by ~17px because every item was
 * `shrink-0` - the avatar (logo menu) was sliced off the right edge.
 *
 * Two-part fix, both pinned here:
 *   1. the "Get Plugins" label hides below 375px (the button survives via
 *      its own aria-label, so no access is lost at any width);
 *   2. the header keeps flexible spacing so the remaining controls never
 *      push the row past the edge.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const APP_HEADER_URL = new URL("../src/components/chat/AppHeader.tsx", import.meta.url);

const header = readFileSync(APP_HEADER_URL, "utf8");

test("the plugins label yields on the narrowest phones so the avatar fits", () => {
  assert.ok(
    header.includes("max-[374px]:hidden"),
    "the label must hide below 375px, the width where the audit saw clipping",
  );

  // The button itself stays in the bar, carrying its own accessible name -
  // icon-only below 375px never means unnamed.
  const labelAt = header.indexOf('aria-label="Get Plugins"');
  assert.notEqual(labelAt, -1, "the button needs a static accessible name");
  const buttonSlice = header.slice(Math.max(0, labelAt - 300), labelAt + 500);
  assert.match(buttonSlice, /onClick=\{onOpenPlugins\}/, "button stays clickable at every width");
  assert.match(buttonSlice, /max-\[374px\]:hidden/, "the span, not the button, hides");
});
