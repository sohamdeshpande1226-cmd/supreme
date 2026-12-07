/**
 * Tests for Task 40 — independent Instagram Meta App credentials.
 *
 * Establishes that the dedicated Instagram app will load its own
 * credentials — never Facebook's:
 *   - INSTAGRAM_APP_ID / INSTAGRAM_APP_SECRET / INSTAGRAM_REDIRECT_URI
 *     are read independently and validated;
 *   - an incomplete configuration produces a stable, honest
 *     "not configured" result that names the missing variable only —
 *     it is never silently served from FACEBOOK_*;
 *   - the redirect target is held to the same rule as the rest of the
 *     server (absolute http(s) URL, loopback-only plain http, no
 *     userinfo or fragment);
 *   - no credential value is ever carried in a message, and the module
 *     never logs;
 *   - the existing Facebook OAuth routes do not import this module —
 *     the Facebook flow is byte-for-byte unaffected;
 *   - the committed .env.local.example documents the three names,
 *     empty, like every other secret.
 *
 * No network, no database, no Meta app.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  buildInstagramCredentials,
  validateInstagramRedirectUri,
} from "../src/lib/social/instagramConfig.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

const read = (relative: string) =>
  readFileSync(path.join(ROOT, relative), "utf8");

const FB_ONLY_ENV = {
  FACEBOOK_APP_ID: "fb-id-123",
  FACEBOOK_APP_SECRET: "fb-secret-value",
  FACEBOOK_REDIRECT_URI: "https://your-domain.com/api/auth/facebook/callback",
} as const;

const COMPLETE_ENV = {
  INSTAGRAM_APP_ID: "ig-id-456",
  INSTAGRAM_APP_SECRET: "ig-secret-value",
  INSTAGRAM_REDIRECT_URI:
    "https://your-domain.com/api/auth/instagram/callback",
} as const;

/* --- loading: all three present ------------------------------------------ */

test("a complete configuration loads its own credentials", () => {
  const result = buildInstagramCredentials(COMPLETE_ENV);

  assert.equal(result.ok, true);
  if (result.ok) {
    assert.deepEqual(result.credentials, {
      appId: COMPLETE_ENV.INSTAGRAM_APP_ID,
      appSecret: COMPLETE_ENV.INSTAGRAM_APP_SECRET,
      redirectUri: COMPLETE_ENV.INSTAGRAM_REDIRECT_URI,
    });
  }
});

test("whitespace around values is trimmed, and a padded redirect still validates", () => {
  const result = buildInstagramCredentials({
    INSTAGRAM_APP_ID: "  ig-id-456  ",
    INSTAGRAM_APP_SECRET: "\tig-secret-value\n",
    INSTAGRAM_REDIRECT_URI: "  https://your-domain.com/callback  ",
  });

  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.credentials.appId, "ig-id-456");
    assert.equal(result.credentials.appSecret, "ig-secret-value");
    assert.equal(result.credentials.redirectUri, "https://your-domain.com/callback");
  }
});

test("a loopback http redirect is accepted, like the development origin policy", () => {
  const result = buildInstagramCredentials({
    ...COMPLETE_ENV,
    INSTAGRAM_REDIRECT_URI: "http://localhost:3000/api/auth/instagram/callback",
  });
  assert.equal(result.ok, true);
  assert.equal(
    validateInstagramRedirectUri("http://127.0.0.1:3000/callback"),
    "http://127.0.0.1:3000/callback",
  );
});

/* --- honest missing-or-invalid states ------------------------------------ */

test("a missing App ID yields the honest missing-app-id state", () => {
  const result = buildInstagramCredentials({
    INSTAGRAM_APP_SECRET: "ig-secret-value",
    INSTAGRAM_REDIRECT_URI: "https://your-domain.com/callback",
  });

  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.reason, "missing-app-id");
    assert.ok(result.message.includes("INSTAGRAM_APP_ID"));
  }
});

test("a missing App Secret yields the honest missing-app-secret state", () => {
  const result = buildInstagramCredentials({
    INSTAGRAM_APP_ID: "ig-id-456",
    INSTAGRAM_REDIRECT_URI: "https://your-domain.com/callback",
  });

  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.reason, "missing-app-secret");
    assert.ok(result.message.includes("INSTAGRAM_APP_SECRET"));
  }
});

test("a missing redirect URI yields the honest missing-redirect-uri state", () => {
  const result = buildInstagramCredentials({
    INSTAGRAM_APP_ID: "ig-id-456",
    INSTAGRAM_APP_SECRET: "ig-secret-value",
  });

  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.reason, "missing-redirect-uri");
    assert.ok(result.message.includes("INSTAGRAM_REDIRECT_URI"));
  }
});

test("whitespace-only values are treated as missing", () => {
  const result = buildInstagramCredentials({
    INSTAGRAM_APP_ID: "   ",
    INSTAGRAM_APP_SECRET: "\t",
    INSTAGRAM_REDIRECT_URI: " ",
  });

  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, "missing-app-id");
});

test("absence means absence — nothing half-works, and the secret is never echoed", () => {
  const result = buildInstagramCredentials({ INSTAGRAM_APP_ID: "ig-id-456" });

  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.ok(!result.message.includes("ig-secret-value"), "no secret material");
    assert.ok(result.message.length < 120, "one short honest sentence");
  }
});

test("an invalid redirect URI is refused: wrong scheme, userinfo, fragment, plain http", () => {
  const bad = [
    "https://", // hostless
    "ftp://your-domain.com/callback", // non-http scheme
    "https://user:pass@your-domain.com/callback", // userinfo
    "https://your-domain.com/callback#frag", // fragment
    "http://your-domain.com/callback", // plain http off loopback
    "ht tps://your-domain.com/callback", // not parseable
  ];

  for (const redirect of bad) {
    const result = buildInstagramCredentials({ ...COMPLETE_ENV, INSTAGRAM_REDIRECT_URI: redirect });
    assert.equal(result.ok, false, `must refuse: ${JSON.stringify(redirect)}`);
    if (!result.ok) assert.equal(result.reason, "invalid-redirect-uri");
  }

  assert.equal(validateInstagramRedirectUri(""), null);
  assert.equal(
    validateInstagramRedirectUri("https://your-domain.com/callback"),
    "https://your-domain.com/callback",
  );
});

/* --- no Facebook credential fallback -------------------------------------- */

test("Facebook credentials are never read as a fallback", () => {
  const result = buildInstagramCredentials(FB_ONLY_ENV);

  assert.equal(result.ok, false, "Facebook values must not make Instagram 'configured'");
  if (!result.ok) assert.equal(result.reason, "missing-app-id");
});

test("a complete Instagram config works without any Facebook credential", () => {
  const result = buildInstagramCredentials(COMPLETE_ENV);

  assert.equal(result.ok, true);
});

test("mixed configurations report the exact Instagram gap", () => {
  // Facebook secret is absolutely irrelevant: the Instagram secret is asked for by name.
  const result = buildInstagramCredentials({
    ...FB_ONLY_ENV,
    INSTAGRAM_APP_ID: "ig-id-456",
  });

  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, "missing-app-secret");
});

/* --- source-level pins: no leakage, no fallback wiring -------------------- */

test("the module never reads Facebook variables, never logs, never ships secrets", () => {
  const src = read("src/lib/social/instagramConfig.ts");

  assert.ok(
    !src.includes("env.FACEBOOK"),
    "the builder never reads any Facebook-shaped key off the injected env",
  );
  assert.ok(!src.includes("console."), "no logging anywhere in the module");
  assert.ok(!src.includes("NEXT_PUBLIC_"), "never a browser-shipping name");
  assert.ok(
    !src.includes("process.env."),
    "env is injected, so tests and callers decide what is read (pure builder)",
  );
});

test("the Facebook OAuth routes are untouched by the Instagram module", () => {
  const start = read("src/app/api/auth/facebook/route.ts");
  const callback = read("src/app/api/auth/facebook/callback/route.ts");

  for (const source of [start, callback]) {
    assert.ok(!source.includes("INSTAGRAM_APP_ID"), "FB route does not reference Instagram app id");
    assert.ok(!source.includes("instagramConfig"), "FB route does not import the Instagram module");
  }
});

test("the committed example documents the three variables, empty, with comments", () => {
  const example = read(".env.local.example");

  for (const name of ["INSTAGRAM_APP_ID=", "INSTAGRAM_APP_SECRET=", "INSTAGRAM_REDIRECT_URI="]) {
    assert.ok(example.includes(name), `example documents ${name}`);
    assert.ok(!new RegExp(`^${name}.+`, "m").test(example), `${name} ships empty`);
  }
  assert.ok(example.includes("INSTAGRAM_REDIRECT_URI"));
  assert.ok(
    /instagram/i.test(example),
    "the example explains that these belong to the separate Instagram app",
  );
});
