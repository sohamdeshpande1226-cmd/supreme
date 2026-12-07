/**
 * Tests for Task 12 of the social-scheduler security hardening:
 * media_url length and embedded-credentials validation, added to the
 * ONE pure function Task 11 introduced (mediaUrlError in src/lib/
 * social/scheduledPostRequest.ts), which both write paths — POST
 * (INSERT) and PATCH (UPDATE) — already call before any database
 * statement. Routes therefore carry no length or credential logic of
 * their own: the wiring half proves that single-source property and
 * the before-the-DB ordering.
 *
 * Covered per the task list: length 2048 accepted / 2049 rejected,
 * username-only, password-only and combined credentials rejected,
 * normal HTTPS accepted, HTTP and malformed still rejected (Task 11
 * messages byte-identical), missing and null still accepted.
 *
 * No host allow-lists, no URL fetching, no R2/media-upload work.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  INVALID_MEDIA_URL_MESSAGE,
  MAX_MEDIA_URL_LENGTH,
  MEDIA_URL_CREDENTIALS_MESSAGE,
  MEDIA_URL_HTTPS_MESSAGE,
  MEDIA_URL_LENGTH_MESSAGE,
  mediaUrlError,
} from "../src/lib/social/scheduledPostRequest.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

const POST_ROUTE = readFileSync(
  path.join(ROOT, "src", "app", "api", "scheduled-posts", "route.ts"),
  "utf8",
);
const ID_ROUTE = readFileSync(
  path.join(ROOT, "src", "app", "api", "scheduled-posts", "[id]", "route.ts"),
  "utf8",
);

const POST = POST_ROUTE.slice(POST_ROUTE.indexOf("export async function POST"));
const PATCH_AT = ID_ROUTE.indexOf("export async function PATCH");
const DELETE_AT = ID_ROUTE.indexOf("export async function DELETE");
const PATCH = ID_ROUTE.slice(PATCH_AT, DELETE_AT);
const DELETE_HANDLER = ID_ROUTE.slice(DELETE_AT);

/** A valid HTTPS prefix — 24 characters, so lengths are easy to hit exactly. */
const HTTPS_PREFIX = "https://cdn.example.com/";
const urlOfLength = (total: number) =>
  HTTPS_PREFIX + "a".repeat(total - HTTPS_PREFIX.length);

/* --- length boundary ------------------------------------------------------ */

test("URL length 2048 is accepted by the length check", () => {
  assert.equal(MAX_MEDIA_URL_LENGTH, 2048, "the documented cap is exactly 2048");

  const atCap = urlOfLength(2048);
  assert.equal(atCap.length, 2048, "the fixture is exactly 2048 characters");
  assert.equal(
    mediaUrlError(atCap),
    null,
    "a valid HTTPS URL of exactly 2048 characters passes",
  );
});

test("URL length 2049 is rejected with the length message", () => {
  const overCap = urlOfLength(2049);
  assert.equal(overCap.length, 2049);

  assert.equal(
    mediaUrlError(overCap),
    MEDIA_URL_LENGTH_MESSAGE,
    "one character over the cap must be rejected",
  );
  assert.equal(
    MEDIA_URL_LENGTH_MESSAGE,
    "Media URL exceeds the maximum length of 2048 characters",
    "the message names the number",
  );

  // Length wins even when the over-long URL would also fail another
  // rule (checked before parsing, so huge strings never reach it).
  assert.equal(
    mediaUrlError("http://cdn.example.com/" + "b".repeat(3000)),
    MEDIA_URL_LENGTH_MESSAGE,
  );
});

/* --- embedded credentials -------------------------------------------------- */

test("username credentials are rejected", () => {
  assert.equal(
    mediaUrlError("https://user@cdn.example.com/x.jpg"),
    MEDIA_URL_CREDENTIALS_MESSAGE,
    "username-only userinfo must be rejected",
  );
});

test("password credentials are rejected", () => {
  assert.equal(
    mediaUrlError("https://:s3cret@cdn.example.com/x.jpg"),
    MEDIA_URL_CREDENTIALS_MESSAGE,
    "password-only userinfo must be rejected",
  );
});

test("username + password credentials are rejected", () => {
  assert.equal(
    mediaUrlError("https://user:s3cret@cdn.example.com/x.jpg"),
    MEDIA_URL_CREDENTIALS_MESSAGE,
    "combined userinfo must be rejected",
  );
  assert.equal(
    MEDIA_URL_CREDENTIALS_MESSAGE,
    "Media URL must not contain embedded username or password credentials",
    "the message is clear about both halves of userinfo",
  );

  // An EMPTY userinfo (a stray "@") carries no secret and stays allowed.
  assert.equal(mediaUrlError("https://@cdn.example.com/x.jpg"), null);
});

/* --- Task 11 behaviour preserved ------------------------------------------ */

test("a normal HTTPS URL is accepted", () => {
  const accepted = [
    "https://cdn.example.com/photo.jpg",
    "https://example.com",
    "https://cdn.example.com/a/b/c.png?width=1200&signature=" + "x".repeat(400),
    HTTPS_PREFIX + "b".repeat(100),
  ];

  for (const url of accepted) {
    assert.equal(mediaUrlError(url), null, `must accept: ${url.slice(0, 60)}`);
  }
});

test("HTTP and malformed URLs are still rejected — Task 11 messages intact", () => {
  assert.equal(mediaUrlError("http://cdn.example.com/x.jpg"), MEDIA_URL_HTTPS_MESSAGE);
  assert.equal(mediaUrlError("javascript:alert(1)"), MEDIA_URL_HTTPS_MESSAGE);
  assert.equal(mediaUrlError("ftp://files.example.com/x.jpg"), MEDIA_URL_HTTPS_MESSAGE);
  // Protocol is checked before credentials: an HTTP URL with userinfo
  // still fails with the HTTPS message (Task 11's rule stays first).
  assert.equal(
    mediaUrlError("http://user:pass@cdn.example.com/x.jpg"),
    MEDIA_URL_HTTPS_MESSAGE,
  );
  assert.equal(mediaUrlError("not-a-url"), INVALID_MEDIA_URL_MESSAGE);
  assert.equal(mediaUrlError(""), INVALID_MEDIA_URL_MESSAGE);

  // Non-string input keeps its original message and never throws.
  for (const value of [42, true, {}, []] as unknown[]) {
    assert.doesNotThrow(() => mediaUrlError(value));
    assert.equal(mediaUrlError(value), INVALID_MEDIA_URL_MESSAGE);
  }
});

test("missing and null media_url are still accepted", () => {
  assert.equal(mediaUrlError(undefined), null, "absent media allowed");
  assert.equal(mediaUrlError(null), null, "null media allowed (clears on PATCH)");
});

/* --- route wiring: single source, before every write ----------------------- */

test("POST routes every media decision through the one function, before its DB writes", () => {
  assert.ok(POST.includes("mediaUrlError(media_url)"), "single function used");

  const rateAt = POST.indexOf("limiter.check(");
  const verdictAt = POST.indexOf("mediaUrlError(media_url)");
  const sqlAt = POST.indexOf("sql`");

  assert.ok(rateAt >= 0, "Task-7 rate limit still there");
  assert.ok(verdictAt > rateAt, "rate limit still first (req 7 of earlier tasks)");
  assert.ok(sqlAt > verdictAt, "all media validation before any DB statement");

  // Single source: no length or credential logic of its own in the route.
  assert.ok(!POST.includes("2048"), "no route-local length constant");
  assert.ok(!POST.includes(".username"), "no route-local credentials logic");
  assert.ok(!POST.includes("MAX_MEDIA_URL_LENGTH"), "length rule lives in the lib");
  assert.ok(
    POST.includes('"Invalid media URL"'),
    "original non-string type check preserved",
  );
});

test("PATCH routes every media decision through the one function, before its UPDATE", () => {
  assert.ok(PATCH.includes("mediaUrlError(media_url)"), "single function used");

  const rateAt = PATCH.indexOf("limiter.check(");
  const verdictAt = PATCH.indexOf("mediaUrlError(media_url)");
  const sqlAt = PATCH.indexOf("sql`");

  assert.ok(rateAt >= 0, "Task-8 rate limit still there");
  assert.ok(verdictAt > rateAt, "rate limit still first (req 7 of earlier tasks)");
  assert.ok(sqlAt > verdictAt, "all media validation before the UPDATE");

  assert.ok(!PATCH.includes("2048"), "no route-local length constant");
  assert.ok(!PATCH.includes(".username"), "no route-local credentials logic");
  assert.ok(
    PATCH.includes('"Invalid media URL"'),
    "original non-string type check preserved",
  );

  // DELETE never touches media validation (it accepts no media_url).
  assert.ok(!DELETE_HANDLER.includes("mediaUrlError"));
  assert.ok(DELETE_HANDLER.includes("deleteLimiter.check("), "DELETE untouched");
});
