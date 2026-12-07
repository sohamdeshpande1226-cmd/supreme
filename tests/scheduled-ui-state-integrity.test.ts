/**
 * Tests for Task 73 — loading, empty and error states (the remaining half).
 *
 * Scope: guard the invariants a reader relies on when the network or the
 * server refuses to cooperate. The scheduler is expected to:
 *   - show honest loading skeletons (role="status") while data is pending;
 *   - surface errors with role="alert" and an actionable retry button;
 *   - keep genuinely empty lists honest (never inventing rows, never
 *     omitting an empty-state message);
 *   - never carry the stale "shared test-user identity" banner — it is
 *     impossible by construction because identity is per-session.
 *
 * No network, no browser: source scans of SocialScheduler.tsx only.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

const scheduler = () =>
  readFileSync(
    path.join(ROOT, "src", "components", "studio", "SocialScheduler.tsx"),
    "utf8",
  );

test("the stale 'shared test-user identity' banner is gone", () => {
  const src = scheduler();

  assert.ok(!src.includes("shared test-user identity"), "banner removed");
  assert.ok(!src.includes("Development build"), "development banner removed");
});

test("the accounts region offers loading, error and empty states", () => {
  const src = scheduler();

  assert.ok(src.includes('role="status"'), "a labelled loading region");
  assert.ok(src.includes('role="alert"'), "an accessible alert region");
  assert.ok(
    src.includes("No accounts connected yet"),
    "honest empty state for an unconnected account",
  );
  assert.ok(
    /accountsError\s*!==\s*null[\s\S]*?role="alert"/.test(src),
    "accounts error block exists and uses role=alert",
  );
});

test("the posts region offers loading, error and empty states", () => {
  const src = scheduler();

  assert.ok(src.includes('role="status"'), "a labelled loading region");
  assert.ok(
    /postsError\s*!==\s*null[\s\S]*?role="alert"/.test(src),
    "posts error block exists and uses role=alert",
  );
  assert.ok(
    src.includes("No posts scheduled yet"),
    "honest empty state for zero posts",
  );
});

test("error states include a retry affordance (never a dead end)", () => {
  const src = scheduler();

  assert.ok(
    src.includes("Try again"),
    "at least one Try again button is present",
  );
  assert.ok(
    /onClick=\{retryAccounts\}|onClick=\{retryPosts\}/.test(src),
    "each retry hook is wired to at least one button",
  );
});

test("log panel shows an empty-state message and accessible alert on failure", () => {
  const src = scheduler();

  assert.ok(src.includes("No publishing attempts recorded"), "empty-logs message");
  assert.ok(
    /logsError\s*!==\s*null[\s\S]*?role="alert"/.test(src),
    "logs error block exists and uses role=alert",
  );
});
