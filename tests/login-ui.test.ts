/**
 * Tests for the login/signup UI (Task 27, findings 1 and 10).
 *
 * Contracts under test:
 *   - /login and /signup exist, render the shared AuthCard with the right
 *     mode, and surface `?error=` from a failed Google callback;
 *   - the card starts the official POST /api/auth/login/google flow and
 *     navigates to the server-provided authorization URL, showing the
 *     server's own honest message on failure;
 *   - navigation between login and signup (and back to the app) exists;
 *   - no password fields, no HTML injection, no secrets: Google-only by
 *     architecture (emailAndPassword is disabled in authConfig);
 *   - OAuth error codes map to honest copy; unknown codes never echo the
 *     raw value back;
 *   - the header logo menu links to /login, so the flow is discoverable.
 *
 * Run on Node's built-in test runner - no framework, no network, no DOM.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { describeOAuthError } from "../src/lib/authError.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

function read(relativePath: string): string {
  return readFileSync(path.join(ROOT, relativePath), "utf8");
}

const loginPage = read("src/app/login/page.tsx");
const signupPage = read("src/app/signup/page.tsx");
const authCard = read("src/components/auth/AuthCard.tsx");
const logoMenu = read("src/components/brand/LogoMenu.tsx");

/* --- pages ---------------------------------------------------------------- */

test("login and signup pages render the shared card with the right mode", () => {
  assert.ok(loginPage.includes('mode="login"'));
  assert.ok(loginPage.includes('PageProps<"/login">'));
  assert.ok(loginPage.includes("await props.searchParams"));
  assert.ok(loginPage.includes('searchParams.error'));

  assert.ok(signupPage.includes('mode="signup"'));
  assert.ok(signupPage.includes('PageProps<"/signup">'));
  assert.ok(signupPage.includes("await props.searchParams"));

  // Distinct titles, both exported as static metadata from a server page.
  assert.ok(loginPage.includes("export const metadata"));
  assert.ok(signupPage.includes("export const metadata"));
  assert.ok(loginPage.includes("Sign in - Supreme AI"));
  assert.ok(signupPage.includes("Create account - Supreme AI"));

  // Both pages are blocking routes (Cache Components): they read
  // `searchParams` for the OAuth error, so they opt out of static-shell
  // prerendering rather than hiding the read behind Suspense.
  assert.ok(loginPage.includes("export const instant = false"));
  assert.ok(signupPage.includes("export const instant = false"));
});

/* --- the card ------------------------------------------------------------- */

test("AuthCard starts the official Google flow and reports honest failures", () => {
  assert.ok(authCard.includes('"/api/auth/login/google"'), "must call the login route");
  assert.ok(authCard.includes('method: "POST"'));
  // Navigation uses the SERVER-provided URL, never one built client-side.
  assert.ok(authCard.includes("window.location.assign(payload.url)"));
  // Failures show the server's own message, with an honest fallback.
  assert.ok(authCard.includes("payload?.message ??"));
  assert.ok(authCard.includes('"Sign-in is temporarily unavailable"'));
  assert.ok(authCard.includes('role="alert"'));
  assert.ok(authCard.includes("aria-busy"));
  assert.ok(authCard.includes("Continue with Google"));
});

test("AuthCard links login to signup and back to the app", () => {
  // Both directions come from the one component, so the pair cannot drift.
  assert.ok(authCard.includes('href={isLogin ? "/signup" : "/login"}'));
  assert.ok(authCard.includes('href="/"'));
  assert.ok(authCard.includes('import Link from "next/link"'));
});

test("AuthCard adds no password fields, no HTML injection, no secrets", () => {
  for (const forbidden of [
    'type="password"',
    "dangerouslySetInnerHTML",
    "GOOGLE_CLIENT",
    "BETTER_AUTH",
    ".env",
    "eval(",
  ]) {
    assert.ok(!authCard.includes(forbidden), `must not reference ${forbidden}`);
  }

  // Google-only architecture: authConfig keeps emailAndPassword disabled,
  // so there is no credential form here to invent.
  const authConfig = read("src/lib/server/authConfig.ts");
  assert.ok(authConfig.includes("emailAndPassword: { enabled: false }"));
});

/* --- OAuth error copy ------------------------------------------------------ */

test("OAuth error codes map to honest copy; unknown codes stay generic", () => {
  // No error, nothing to say.
  assert.equal(describeOAuthError(null), null);
  assert.equal(describeOAuthError(undefined), null);
  assert.equal(describeOAuthError(""), null);

  // Codes we can explain get an actionable sentence.
  const denied = describeOAuthError("access_denied");
  assert.ok(denied && denied.includes("Nothing was changed"), denied ?? "");

  const mismatch = describeOAuthError("state_mismatch");
  assert.ok(mismatch && mismatch.includes("could not be verified"), mismatch ?? "");

  // Unknown code: the generic line, and the raw value never reaches the
  // reader - not as text, not as markup.
  const fallback = describeOAuthError("definitely_not_a_real_code");
  assert.equal(fallback, "Sign-in could not be completed. Please try again.");
  assert.ok(!fallback!.includes("definitely_not_a_real_code"));

  // Every mapped message is a non-empty sentence that does not echo its
  // own code.
  for (const code of [
    "access_denied",
    "state_mismatch",
    "no_code",
    "invalid_code",
    "unable_to_get_user_info",
    "oauth_provider_not_found",
    "email_not_found",
    "email_not_verified",
    "email_does_not_match",
    "account_already_linked_to_different_user",
    "internal_server_error",
  ]) {
    const message = describeOAuthError(code);
    assert.ok(message && message.length > 20, `message for ${code}`);
    assert.ok(!message!.includes(code), `must not echo the raw code for ${code}`);
  }
});

/* --- entry point ------------------------------------------------------------ */

test("the header logo menu links to the sign-in page", () => {
  assert.ok(logoMenu.includes('href="/login"'), "menu must link to /login");
  assert.ok(logoMenu.includes("Sign in"));
  assert.ok(logoMenu.includes('import Link from "next/link"'), "use Next's Link, not a bare <a>");
  assert.ok(logoMenu.includes('role="menuitem"'), "the link must be a menu item");
});
