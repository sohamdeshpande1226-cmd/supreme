/**
 * Tests for the OAuth scope builder (facebookScopes / feature flag).
 *
 * The critical regression: with the Instagram flag OFF (the default) the
 * consent URL must carry the EXACT legacy Facebook scope string, so
 * existing Facebook connecting cannot change by accident. And even with
 * the flag ON, no Instagram publishing permission may appear anywhere —
 * Phase 1 is connection only.
 *
 * Run on Node's built-in test runner - pure functions, no network.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  FACEBOOK_BASE_SCOPES,
  INSTAGRAM_BASIC_SCOPE,
  buildFacebookScopes,
  instagramScopesEnabled,
} from "../src/lib/social/oauthScopes.ts";

/** The scope string Facebook connect has always sent, character for character. */
const LEGACY_SCOPE =
  "public_profile,pages_show_list,pages_read_engagement,pages_manage_posts";

test("the feature flag is OFF unless INSTAGRAM_SCOPES_ENABLED is exactly '1'", () => {
  assert.equal(instagramScopesEnabled({}), false);
  assert.equal(instagramScopesEnabled({ INSTAGRAM_SCOPES_ENABLED: "" }), false);
  assert.equal(instagramScopesEnabled({ INSTAGRAM_SCOPES_ENABLED: "0" }), false);
  assert.equal(instagramScopesEnabled({ INSTAGRAM_SCOPES_ENABLED: "true" }), false);
  assert.equal(instagramScopesEnabled({ INSTAGRAM_SCOPES_ENABLED: "yes" }), false);
  assert.equal(instagramScopesEnabled({ INSTAGRAM_SCOPES_ENABLED: "1" }), true);
});

test("flag OFF produces the exact legacy Facebook scope string", () => {
  assert.equal(buildFacebookScopes(false), LEGACY_SCOPE);

  assert.deepEqual([...FACEBOOK_BASE_SCOPES], [
    "public_profile",
    "pages_show_list",
    "pages_read_engagement",
    "pages_manage_posts",
  ]);
});

test("flag ON adds instagram_basic and nothing else", () => {
  assert.equal(buildFacebookScopes(true), `${LEGACY_SCOPE},instagram_basic`);
  assert.equal(INSTAGRAM_BASIC_SCOPE, "instagram_basic");

  const scopes = buildFacebookScopes(true).split(",");
  assert.ok(scopes.includes("instagram_basic"));

  // Phase 1 must never request an Instagram publishing permission.
  for (const forbidden of [
    "instagram_content_publish",
    "instagram_content_publishing",
    "instagram_manage_contents",
    "instagram_manage_insights",
  ]) {
    assert.ok(!scopes.includes(forbidden), `must not request ${forbidden}`);
  }
});
