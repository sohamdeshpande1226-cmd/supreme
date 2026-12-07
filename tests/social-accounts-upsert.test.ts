/**
 * Task 31R (M1): behavioural proof of the reconnect/upsert contract in
 * lib/db/social-accounts.ts.
 *
 * The table has NO unique constraint on (user_id, platform,
 * platform_user_id), so the helper's own UPDATE-then-INSERT discipline is
 * what makes a duplicate record impossible. These tests run the REAL
 * helper against an injected recording executor — no database, no
 * network, no migration — and prove:
 *
 *   - a reconnect is exactly ONE UPDATE, keyed on the full
 *     (user_id, platform, platform_user_id) triple, returning the SAME
 *     row id (the scheduled_posts foreign key survives);
 *   - a first connect is UPDATE-miss then INSERT, both statements
 *     carrying the identical key, so the next reconnect can only update;
 *   - repeated reconnects never reach the INSERT path at all;
 *   - the sealed token travels verbatim — the db layer sees no plaintext
 *     and never re-encrypts — and absent optional fields become null.
 *
 * The module resolves its real SQL client lazily — only when a
 * statement runs WITHOUT an injected executor — so importing it here
 * constructs no client, reads no environment and opens no connection.
 * Every call below passes the recorder; the real path is never taken.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  saveSocialAccount,
  type SaveSocialAccountInput,
  type SqlExecutor,
} from "../src/lib/db/social-accounts.ts";

const EXPIRES = "2026-12-31T00:00:00.000Z";
const SEALED = "v1:YWJj:ZGVm:aWdo";

const INPUT: SaveSocialAccountInput = {
  userId: "user-a",
  platform: "facebook",
  platformUserId: "111",
  accountName: "Page One",
  encryptedToken: SEALED,
  tokenExpiresAt: EXPIRES,
};

interface ExecCall {
  /** The tagged-template text with interpolations collapsed to "?". */
  text: string;
  values: unknown[];
}

/** Serves scripted row-arrays in order and records every statement. */
function recordingExec(responses: Record<string, unknown>[][]): {
  exec: SqlExecutor;
  calls: ExecCall[];
} {
  const calls: ExecCall[] = [];
  let index = 0;

  const exec: SqlExecutor = (strings, ...values) => {
    calls.push({ text: strings.join("?").trim(), values });
    const response = responses[index++] ?? [];
    return Promise.resolve(response);
  };

  return { exec, calls };
}

test("reconnect is ONE keyed UPDATE — same row id back, no INSERT ever runs", async () => {
  const existingRow = {
    id: "3f1c9d2e-row-uuid",
    user_id: "user-a",
    platform: "facebook",
    platform_user_id: "111",
    account_name: "Page One",
    access_token: SEALED,
    token_expires_at: EXPIRES,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-02T00:00:00.000Z",
  };
  const { exec, calls } = recordingExec([[existingRow]]);

  const result = await saveSocialAccount(INPUT, exec);

  assert.equal(calls.length, 1, "a reconnect runs exactly one statement");
  const call = calls[0]!;
  assert.ok(call.text.startsWith("UPDATE social_accounts"), call.text);
  assert.ok(!call.text.includes("INSERT"), "no insert — no duplicate record");
  assert.ok(call.text.includes("RETURNING *"), "the existing id comes back");

  // Keyed on the FULL triple — the last three interpolations are the
  // WHERE clause, so the update can only ever touch this caller's row.
  assert.deepEqual(call.values.slice(-3), ["user-a", "facebook", "111"]);
  // SET clause order: name, sealed token, expiry (updated_at = now() is
  // not a parameter).
  assert.deepEqual(call.values.slice(0, 3), ["Page One", SEALED, EXPIRES]);

  // The row identity is preserved — scheduled_posts keeps its FK target.
  assert.equal((result as { id?: string }).id, "3f1c9d2e-row-uuid");
});

test("a first connect is UPDATE-miss then INSERT, both carrying the identical key", async () => {
  const insertedRow = { id: "brand-new-row-uuid", user_id: "user-a" };
  const { exec, calls } = recordingExec([[], [insertedRow]]);

  const result = await saveSocialAccount(INPUT, exec);

  assert.equal(calls.length, 2, "miss then insert — the documented upsert");
  assert.ok(calls[0]!.text.startsWith("UPDATE social_accounts"), calls[0]!.text);
  assert.ok(calls[1]!.text.startsWith("INSERT INTO social_accounts"), calls[1]!.text);

  // The INSERT targets exactly the triple the UPDATE probed, so a later
  // reconnect finds the row and updates it instead of inserting again.
  assert.deepEqual(calls[1]!.values.slice(0, 3), calls[0]!.values.slice(-3));
  assert.deepEqual(calls[1]!.values, [
    "user-a",
    "facebook",
    "111",
    "Page One",
    SEALED,
    EXPIRES,
  ]);

  // The sealed payload travels verbatim: the db layer never sees
  // plaintext and never re-encrypts (sealing happens before this call).
  assert.equal(calls[1]!.values[4], SEALED);
  assert.equal((result as { id?: string }).id, "brand-new-row-uuid");
});

test("absent name and expiry become null — never undefined, never omitted", async () => {
  const minimal: SaveSocialAccountInput = {
    userId: "user-b",
    platform: "facebook",
    platformUserId: "222",
    encryptedToken: SEALED,
  };
  const { exec, calls } = recordingExec([[], [{ id: "minimal-row" }]]);

  await saveSocialAccount(minimal, exec);

  assert.deepEqual(calls[0]!.values, [null, SEALED, null, "user-b", "facebook", "222"]);
  assert.deepEqual(calls[1]!.values, ["user-b", "facebook", "222", null, SEALED, null]);
});

test("repeated reconnects stay on the UPDATE path — duplicates are structurally impossible", async () => {
  const row = { id: "stable-uuid" };
  const { exec, calls } = recordingExec([[row], [row], [row]]);

  await saveSocialAccount(INPUT, exec);
  await saveSocialAccount(INPUT, exec);
  const renamed = await saveSocialAccount({ ...INPUT, accountName: "Renamed" }, exec);

  assert.equal(calls.length, 3);
  for (const call of calls) {
    assert.ok(
      call.text.startsWith("UPDATE social_accounts"),
      `reconnect must never insert: ${call.text}`,
    );
  }
  // Each reconnect refreshes the stored fields in place…
  assert.equal(calls[2]!.values[0], "Renamed");
  // …and keeps returning the same row identity.
  assert.equal((renamed as { id?: string }).id, "stable-uuid");
});
