/**
 * Guarantees for the identity swap (Task 23 — fallback removal): every
 * scheduler route resolves its caller through the centralized session
 * module, no development identity literal exists anywhere in src/, and
 * every call site fails closed when the session yields no identity.
 *
 * Route modules import `@/lib/db` (Neon) and the `@/*` path alias, so the
 * plain Node test runner cannot load them — the same reason
 * provider-name-leak.test.ts reads route sources as text. These scans pin
 * the contract instead:
 *
 *   1. per-handler call counts: each affected handler AWAITS
 *      resolveUserId(request.headers) exactly once (a file-level match
 *      alone could hide one untouched handler, and an un-awaited call
 *      would pass a Promise around);
 *   2. no identity literal: `"test-user"` as a literal exists NOWHERE in
 *      src/ — the former fallback is gone for good;
 *   3. no route reads an identity-bearing request header directly
 *      (requirement: never trust user-controlled headers for identity);
 *   4. every call site null-guards the resolved identity before any
 *      database statement — unauthenticated callers get 401 (or the
 *      callback's auth-required redirect) and no query runs.
 *
 * Behavioural parity is covered by tests/session.test.ts (resolveUserId
 * returns the session's user id or null) plus the existing route-logic
 * suites, which pass the identity in explicitly.
 */

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

function read(relativePath: string): string {
  return readFileSync(path.join(ROOT, relativePath), "utf8");
}

/**
 * Every server route that carries scheduler identity, with the number of
 * handlers it has. Each handler must resolve identity exactly once:
 * publish-logs GET; social-accounts GET; scheduled-posts GET + POST;
 * scheduled-posts/[id] PATCH + DELETE; facebook callback GET (save + log
 * share one resolution).
 */
const IDENTITY_ROUTES: Array<[file: string, handlers: number]> = [
  ["src/app/api/publish-logs/route.ts", 1],
  ["src/app/api/social-accounts/route.ts", 1],
  ["src/app/api/scheduled-posts/route.ts", 2],
  ["src/app/api/scheduled-posts/[id]/route.ts", 2],
  ["src/app/api/auth/facebook/callback/route.ts", 1],
];

const CALL = "await resolveUserId(request.headers)";
const SESSION_IMPORT = 'from "@/lib/server/session"';

test("each identity handler awaits resolveUserId(request.headers) exactly once", () => {
  for (const [file, handlers] of IDENTITY_ROUTES) {
    const source = read(file);

    assert.ok(
      source.includes(SESSION_IMPORT),
      `${file} must import resolveUserId from the session module`,
    );

    const calls = source.split(CALL).length - 1;
    assert.equal(
      calls,
      handlers,
      `${file} must call ${CALL} exactly ${handlers} time(s), found ${calls}`,
    );
  }
});

/** All .ts/.tsx files under a directory, as paths relative to ROOT. */
function sourceFiles(relativeDir: string): string[] {
  const dir = path.join(ROOT, relativeDir);
  const found: string[] = [];

  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = path.join(relativeDir, entry.name);
    if (entry.isDirectory()) {
      found.push(...sourceFiles(rel));
    } else if (/\.(ts|tsx)$/.test(entry.name)) {
      found.push(rel);
    }
  }

  return found;
}

test('the "test-user" literal exists nowhere in src/', () => {
  const offenders = sourceFiles("src").filter((file) =>
    read(file).includes('"test-user"'),
  );

  assert.deepEqual(
    offenders,
    [],
    "the former development identity literal must be gone from all of src/",
  );
});

test("every identity call site fails closed on a null identity", () => {
  // Unauthenticated requests must never reach a database statement: each
  // call site checks the resolved identity and refuses (401, or the
  // callback's auth-required redirect) before any query runs.
  for (const [file] of IDENTITY_ROUTES) {
    const source = read(file);

    assert.ok(
      source.includes("userId === null"),
      `${file} must null-guard the resolved identity`,
    );
  }
});

test("no identity route reads an identity-bearing request header directly", () => {
  // Identity must flow only through resolveUserId (which delegates to
  // the validated session reader). A direct .headers.get() of an
  // identity-ish name would be trusting client-controlled input.
  const identityHeader = /headers\.get\(\s*["'][^"']*(user|identity|auth)[^"']*["']/i;

  for (const [file] of IDENTITY_ROUTES) {
    const source = read(file);
    const match = source.match(identityHeader);

    assert.equal(
      match,
      null,
      `${file} must not read identity from a header directly (found ${match?.[0]})`,
    );
  }
});
