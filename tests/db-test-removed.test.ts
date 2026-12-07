/**
 * Regression test for Task 16, requirement 3 (audit finding AUD-002):
 * the unauthenticated `/api/db-test` diagnostic endpoint must not exist.
 *
 * Next.js builds API routes from the filesystem, so the absence of
 * `src/app/api/db-test/` IS the endpoint's unavailability — this test
 * fails if anyone ever re-adds the directory (or a file that references
 * the old path), keeping the diagnostic surface out of the app.
 */

import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

test("AUD-002: the db-test route directory does not exist", () => {
  assert.ok(
    !existsSync(path.join(ROOT, "src", "app", "api", "db-test")),
    "src/app/api/db-test must stay removed — no filesystem route, no endpoint",
  );
  assert.ok(
    !existsSync(path.join(ROOT, "src", "app", "api", "db-test", "route.ts")),
    "the route file itself must stay removed",
  );
});

test("AUD-002: nothing in src references the removed diagnostic path", () => {
  const srcDir = path.join(ROOT, "src");
  const entries = readdirSync(srcDir, { recursive: true, encoding: "utf8" }) as string[];

  const sourceFiles = entries.filter(
    (entry) => entry.endsWith(".ts") || entry.endsWith(".tsx"),
  );

  const offenders = sourceFiles.filter((entry) =>
    readFileSync(path.join(srcDir, entry), "utf8").includes("api/db-test"),
  );

  assert.deepEqual(
    offenders,
    [],
    "no source file may point callers back at the removed endpoint",
  );
});
