/**
 * Tests for Task 19B — the session-aware sign-out control in the header
 * logo menu, closing the gap Task 19 identified (POST /api/auth/logout
 * existed but no UI ever called it).
 *
 * Two halves, like the other suites:
 *   - behavioural: the pure response classifiers in src/lib/authUi.ts —
 *     hasServerSession() accepts ONLY the official get-session answer
 *     (`{ session, user }`) and rejects everything else, so the menu can
 *     never show sign-out for an invented session; logoutOutcome()
 *     returns ok only for a genuine 200 + `success: true` and otherwise
 *     carries the server's honest message (or the byte-identical
 *     fallback), so a failed sign-out can never read as success;
 *   - wiring: source scans of LogoMenu.tsx prove the menu probes the
 *     official /api/auth/get-session endpoint on mount (fail-closed,
 *     nothing from storage or cookies), calls the existing
 *     /api/auth/logout route with plain fetch, renders busy / success /
 *     failure states, flips the UI before redirecting to /login, keeps
 *     failures on screen — and that the original sign-in link and menu
 *     plumbing are untouched.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { hasServerSession, logoutOutcome } from "../src/lib/authUi.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

const logoMenu = readFileSync(
  path.join(ROOT, "src", "components", "brand", "LogoMenu.tsx"),
  "utf8",
);

/* --- behaviour: the shared response classifiers -------------------------- */

test("only the official get-session answer counts as a session", () => {
  assert.equal(
    hasServerSession({ session: { token: "s", userId: "u1" }, user: { id: "u1" } }),
    true,
    "the endpoint's real { session, user } payload is a session",
  );

  const rejected: unknown[] = [
    null, // the endpoint's own "signed out" answer
    undefined,
    "session",
    42,
    true,
    [], // arrays are never the answer shape
    {}, // an empty or partial body
    { session: { token: "s" } }, // missing user
    { user: { id: "u1" } }, // missing session
    { session: "s", user: "u" }, // wrong shapes
    { session: [], user: {} }, // wrong shapes
    { error: "Internal server error" }, // a server error body
  ];

  for (const payload of rejected) {
    assert.equal(
      hasServerSession(payload),
      false,
      `must not count ${JSON.stringify(payload)} as a session`,
    );
  }
});

test("sign-out is ok only for a genuine 200 + success: true", () => {
  assert.deepEqual(logoutOutcome(200, { success: true }), { ok: true });

  // The server's own messages are carried through verbatim...
  assert.deepEqual(
    logoutOutcome(503, { success: false, message: "Authentication is not configured" }),
    { ok: false, message: "Authentication is not configured" },
  );
  assert.deepEqual(
    logoutOutcome(503, { success: false, message: "Sign-out is temporarily unavailable" }),
    { ok: false, message: "Sign-out is temporarily unavailable" },
  );
});

test("every non-confirmed answer fails with the honest fallback, never as success", () => {
  const failures: Array<[number, unknown]> = [
    [503, null], // the route's own "not configured" failure
    [200, null], // 200 without the success flag proves nothing
    [200, { success: false }], // failure with no message
    [200, { success: "true" }], // a truthy look-alike is not success
    [503, { success: true }], // a success flag on a failure status proves nothing
    [404, { success: true }],
    [500, "Internal Server Error"], // an HTML/error body
    [200, { message: "" }], // empty/blank/non-string messages
    [200, { message: "   " }],
    [200, { message: 42 }],
    [0, null], // no response at all — the network-failure path
  ];

  for (const [status, payload] of failures) {
    const outcome = logoutOutcome(status, payload);
    assert.equal(
      outcome.ok,
      false,
      `status ${status} + ${JSON.stringify(payload)} must not be a sign-out`,
    );
    assert.equal(
      outcome.message,
      "Sign-out is temporarily unavailable",
      `status ${status} + ${JSON.stringify(payload)} must get the honest fallback`,
    );
  }
});

/* --- wiring: the session probe ------------------------------------------- */

test("the menu probes the official session endpoint once, fail-closed, inventing nothing", () => {
  assert.ok(
    logoMenu.includes('fetch("/api/auth/get-session"'),
    "plain-fetch probe of the official Better Auth endpoint",
  );
  assert.equal(
    logoMenu.split("hasServerSession(").length - 1,
    1,
    "the probe's verdict goes through the tested helper, exactly once",
  );
  assert.ok(
    logoMenu.indexOf("useEffect(") < logoMenu.indexOf('fetch("/api/auth/get-session"'),
    "the probe runs inside an effect, never during render/SSR",
  );
  assert.ok(
    logoMenu.includes(
      'hasServerSession(payload) ? "signed-in" : "signed-out"',
    ),
    "any unverifiable answer resolves to no sign-out control (fail-closed)",
  );

  // Identity is never invented client-side.
  assert.ok(!logoMenu.includes("auth-client"), "no auth-client module — plain fetch only");
  assert.ok(
    !logoMenu.includes("localStorage") && !logoMenu.includes("sessionStorage"),
    "identity is never read from browser storage",
  );
  assert.ok(!logoMenu.includes("document.cookie"), "the session cookie stays server-only");
  assert.ok(!logoMenu.includes(".email"), "no user identity is rendered");
});

/* --- wiring: the sign-out control ---------------------------------------- */

test("sign-out calls the existing route with plain fetch and classifies through the helper", () => {
  assert.ok(logoMenu.includes('fetch("/api/auth/logout"'), "the existing route");
  assert.ok(logoMenu.includes('method: "POST"'), "POST, like the route expects");
  assert.equal(
    logoMenu.split("logoutOutcome(status, payload)").length - 1,
    1,
    "the response path classifies through the tested helper",
  );
  assert.ok(
    logoMenu.includes('import { LOGOUT_FALLBACK_MESSAGE, hasServerSession, logoutOutcome } from "@/lib/authUi"'),
    "the no-response fallback comes from the tested helper module, not a local rewording",
  );
});

test("busy, success and failure states all render honestly", () => {
  // Busy: disabled + aria-busy + a visible loading label.
  assert.ok(
    logoMenu.includes('disabled={signOut.phase === "working"}'),
    "no double submit while working",
  );
  assert.ok(
    logoMenu.includes('aria-busy={signOut.phase === "working"}'),
    "assistive tech is told the action is running",
  );
  assert.ok(
    logoMenu.includes('"Signing out..."'),
    "the working state has a visible label",
  );

  // Failure: an on-screen alert carrying the SERVER's message.
  assert.ok(logoMenu.includes('phase: "failed"'), "the failed phase exists");
  assert.ok(logoMenu.includes('role="alert"'), "failures are announced");
  assert.ok(logoMenu.includes("message: outcome.message"), "the server's own message is shown");
  assert.ok(
    logoMenu.includes("message: LOGOUT_FALLBACK_MESSAGE"),
    "even the no-response path takes the helper's honest fallback",
  );

  // Success: UI flips exactly once — only on the confirmed path — and
  // the flip happens BEFORE the redirect to /login.
  assert.equal(
    logoMenu.split('setSession("signed-out")').length - 1,
    1,
    "only the confirmed success flips the session state",
  );
  const flipAt = logoMenu.indexOf('setSession("signed-out")');
  const redirectAt = logoMenu.indexOf('router.push("/login")');
  assert.ok(flipAt > 0, "success updates the UI");
  assert.ok(
    redirectAt > flipAt,
    "the UI is updated before the reader is sent to /login",
  );

  // Exactly one redirect target, through the router (internal
  // navigation), and it is /login.
  assert.ok(
    logoMenu.includes('import { useRouter } from "next/navigation"'),
    "internal navigation uses the Next.js router",
  );
  assert.equal(
    logoMenu.split("router.push(").length - 1,
    1,
    "success leaves through a single redirect",
  );
  assert.ok(
    !logoMenu.includes("window.location.assign"),
    "no location.assign for an internal page",
  );

  // The failed state never flips the session — a failure keeps the
  // sign-out control on screen (the reader is still signed in).
  const failureBlock = logoMenu.slice(
    logoMenu.indexOf("if (!outcome.ok)"),
    logoMenu.indexOf("// Confirmed: update the UI first"),
  );
  assert.ok(
    !failureBlock.includes('setSession("signed-out")'),
    "a failed sign-out cannot mark the reader signed out",
  );
});

test("sign-in link and sign-out control share one gate — never both", () => {
  assert.ok(
    logoMenu.includes('const showSignIn = session !== "signed-in"'),
    "a single session gate decides which auth entry shows",
  );
  assert.ok(logoMenu.includes("{showSignIn ? ("), "exactly one of the two renders");
  assert.ok(
    logoMenu.includes('"checking" | "signed-out" | "signed-in"'),
    "session state holds only server-confirmed verdicts",
  );
});

/* --- preservation: menu plumbing and the sign-in entry -------------------- */

test("the original sign-in entry and menu plumbing are untouched", () => {
  const preserved = [
    'href="/login"',
    "Sign in",
    'import Link from "next/link"',
    'role="menuitem"',
    '"use client"',
    "handleOpenStudio",
    'aria-haspopup="menu"',
    'aria-label="Supreme AI menu"',
    "buttonRef: React.RefObject<HTMLButtonElement | null>",
    "ref={buttonRef}",
    'event.key !== "Escape"',
    "actionRef",
    "containerRef",
  ];

  for (const marker of preserved) {
    assert.ok(logoMenu.includes(marker), `menu must keep: ${marker}`);
  }
});
