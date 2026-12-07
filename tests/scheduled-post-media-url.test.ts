/**
 * Tests for Task 11 of the social-scheduler security hardening:
 * server-side HTTPS validation for scheduled-post media URLs (audit gap
 * D4 — the routes only type-checked media_url, so http://, javascript:
 * or malformed values were accepted and stored).
 *
 * Both server-side entry points that accept or update media_url are
 * covered:
 *   - POST /api/scheduled-posts        (INSERT),
 *   - PATCH /api/scheduled-posts/[id]  (UPDATE);
 * the cron publisher only READS the stored value, so it is not an
 * entry point and stays untouched (no R2/media-upload work here).
 *
 * The route modules cannot be loaded by the plain Node runner (the `@/*`
 * alias), so the guarantees are pinned in two halves, like the other
 * suites:
 *
 *   - behavioural: mediaUrlError lives in src/lib/social/
 *     scheduledPostRequest.ts, so every required case — HTTPS, HTTP,
 *     other schemes, malformed, missing, null and non-string — is
 *     exercised directly, including the never-throw requirement;
 *   - wiring: source scans of both routes prove the check sits AFTER
 *     the existing type check (its original message preserved) and
 *     BEFORE any database statement, with all rate limits, identity,
 *     ownership, content caps and UUID rules untouched.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  INVALID_MEDIA_URL_MESSAGE,
  MEDIA_URL_HTTPS_MESSAGE,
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

/* --- behavioural: the shared verdict -------------------------------------- */

test("HTTPS media URLs are accepted", () => {
  const accepted = [
    "https://cdn.example.com/photo.jpg",
    "https://example.com",
    "https://cdn.example.com/a/b/c.png?width=1200&v=2#frag",
    "HTTPS://CDN.EXAMPLE.COM/UPPER.JPG", // new URL() normalises the scheme
  ];

  for (const url of accepted) {
    assert.equal(mediaUrlError(url), null, `must accept: ${url}`);
  }
});

test("HTTP media URLs are rejected with the HTTPS message", () => {
  const rejected = [
    "http://cdn.example.com/photo.jpg",
    "HTTP://cdn.example.com/photo.jpg",
    "http://example.com",
    "http://localhost:9000/file.png",
  ];

  for (const url of rejected) {
    assert.equal(
      mediaUrlError(url),
      MEDIA_URL_HTTPS_MESSAGE,
      `must reject with the HTTPS message: ${url}`,
    );
  }
  assert.equal(
    MEDIA_URL_HTTPS_MESSAGE,
    "Media URL must be a valid HTTPS URL",
    "the message is clear about the actual rule",
  );
});

test("every non-HTTPS scheme is rejected (javascript:, data:, ftp:, ...)", () => {
  const rejected = [
    "javascript:alert(1)",
    "data:text/html,<script>x</script>",
    "ftp://files.example.com/x.jpg",
    "file:///C:/secret.txt",
    "ws://example.com/socket",
    "chrome-extension://abcdef/popup.html",
  ];

  for (const url of rejected) {
    assert.equal(
      mediaUrlError(url),
      MEDIA_URL_HTTPS_MESSAGE,
      `must reject the scheme: ${url}`,
    );
  }
});

test("malformed and scheme-less values are rejected, never thrown on", () => {
  const rejected = [
    "not-a-url",
    "example.com/photo.jpg",
    "",
    "https://",
    "ht!tp:/broken",
    "https:// spaces.example.com/x.jpg",
  ];

  for (const value of rejected) {
    assert.doesNotThrow(() => mediaUrlError(value), `must not throw: ${value}`);
    assert.equal(
      mediaUrlError(value),
      INVALID_MEDIA_URL_MESSAGE,
      `must reject as invalid: ${JSON.stringify(value)}`,
    );
  }
  assert.equal(INVALID_MEDIA_URL_MESSAGE, "Invalid media URL");
});

test("missing and null media stay allowed (nullable behaviour preserved)", () => {
  assert.equal(mediaUrlError(undefined), null, "absent media is allowed");
  assert.equal(mediaUrlError(null), null, "null media is allowed (clears on PATCH)");
});

test("non-string input is rejected with the original message, without throwing", () => {
  const cases: unknown[] = [42, 0, true, false, {}, [], ["https://x"], () => "https://x"];

  for (const value of cases) {
    const label = String(value);
    assert.doesNotThrow(
      () => mediaUrlError(value),
      `must not throw for ${label}`,
    );
    assert.equal(
      mediaUrlError(value),
      INVALID_MEDIA_URL_MESSAGE,
      `must reject for ${label}`,
    );
  }
});

/* --- wiring: both entry points -------------------------------------------- */

test("POST applies the HTTPS rule after its type check and before any DB write", () => {
  assert.ok(
    POST_ROUTE.includes('from "@/lib/social/scheduledPostRequest"'),
    "shared validation lib imported",
  );
  assert.ok(POST.includes("mediaUrlError(media_url)"), "verdict used");
  assert.ok(
    POST.includes('"Invalid media URL"'),
    "original non-string message kept exactly",
  );

  const rateAt = POST.indexOf("limiter.check(");
  const typeCheckAt = POST.indexOf('"Invalid media URL"');
  const verdictAt = POST.indexOf("mediaUrlError(media_url)");
  const sqlAt = POST.indexOf("sql`");

  assert.ok(rateAt >= 0, "Task-7 rate limit still there");
  assert.ok(verdictAt > typeCheckAt, "type check first, then the HTTPS verdict");
  assert.ok(sqlAt > verdictAt, "verdict before every database statement (req 6)");
});

test("PATCH applies the HTTPS rule after its type check and before the UPDATE", () => {
  assert.ok(
    ID_ROUTE.includes('from "@/lib/social/scheduledPostRequest"'),
    "shared validation lib imported",
  );
  assert.ok(PATCH.includes("mediaUrlError(media_url)"), "verdict used");
  assert.ok(
    PATCH.includes('"Invalid media URL"'),
    "original non-string message kept exactly",
  );

  const rateAt = PATCH.indexOf("limiter.check(");
  const typeCheckAt = PATCH.indexOf('"Invalid media URL"');
  const verdictAt = PATCH.indexOf("mediaUrlError(media_url)");
  const sqlAt = PATCH.indexOf("sql`");

  assert.ok(rateAt >= 0, "Task-8 rate limit still there");
  assert.ok(verdictAt > typeCheckAt, "type check first, then the HTTPS verdict");
  assert.ok(sqlAt > verdictAt, "verdict before the UPDATE (req 6)");
});

test("all earlier protections are untouched (req 7)", () => {
  // Content cap (Task 10) still enforced on both routes.
  assert.ok(POST.includes("contentOverLimit("), "POST content cap intact");
  assert.ok(PATCH.includes("contentOverLimit("), "PATCH content cap intact");
  assert.ok(POST.includes("message: CONTENT_LIMIT_MESSAGE"), "POST cap message intact");
  assert.ok(PATCH.includes("message: CONTENT_LIMIT_MESSAGE"), "PATCH cap message intact");

  // Rate limits across the file.
  assert.ok(POST.includes("limiter.check("), "POST limiter intact");
  assert.ok(ID_ROUTE.includes("const limiter = createRateLimiter("), "PATCH limiter intact");
  assert.ok(ID_ROUTE.includes("deleteLimiter.check("), "DELETE limiter intact");

  // Identity, ownership, UUID (Task 14 replaced the status allow-list
  // with a blanket own-key rejection — pin updated forward).
  assert.ok(POST.includes("resolveUserId(request.headers)"), "POST identity intact");
  assert.ok(PATCH.includes("resolveUserId(request.headers)"), "PATCH identity intact");
  assert.ok(POST.includes("AND user_id"), "POST ownership intact");
  assert.ok(PATCH.includes("AND user_id = ${userId}"), "PATCH ownership intact");
  assert.ok(PATCH.includes("isUuid(id)"), "UUID validation intact");
  assert.ok(
    PATCH.includes("statusFieldError(body)"),
    "client status rejected at the door (Task 14)",
  );

  // DELETE handler never touched by this task.
  assert.ok(
    DELETE_HANDLER.includes("deleteLimiter.check("),
    "DELETE still guarded by its own limiter",
  );
  assert.ok(!DELETE_HANDLER.includes("mediaUrlError"), "DELETE accepts no media_url");
});
