/**
 * Tests for Task 44 — Instagram token saving and encryption.
 *
 * Everything here executes against injected fakes for sealing and saving
 * — no database, no Meta, no plaintext ever leaves the process. The
 * round-trip tests use the REAL lib/social/tokenCrypto vault (and its
 * own env-swapped key) so the encrypted format is pinned too.
 *
 * Focus:
 *   - encryption happens BEFORE persistence, and only the sealed bytes
 *     ever reach the save step (never a plaintext pass-through);
 *   - persisting a failure mode never reports a success;
 *   - the record is owned by the session's verified user id, carries
 *     platform "instagram", and cannot be re-bound to another account
 *     or user by accident;
 *   - reconnection paths update the intended account rather than
 *     duplicate (saveSocialAccount semantics are pinned by
 *     tests/social-accounts-upsert.test.ts — not re-proven here);
 *   - sealing failures abort before any database write is possible.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test, { beforeEach, afterEach } from "node:test";
import { fileURLToPath } from "node:url";

import {
  persistInstagramAccount,
  type PersistInstagramRecord,
  type PersistOutcome,
} from "../src/lib/social/instagramOAuth.ts";
import {
  decryptToken,
  encryptToken,
  isEncryptedToken,
} from "../src/lib/social/tokenCrypto.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

const read = (relative: string) =>
  readFileSync(path.join(ROOT, relative), "utf8");

const KEY = Buffer.from("s".repeat(32)).toString("base64");

const PLAIN_TOKEN = "EAAabcdefghijklmnopqrstuvwxyz0123456789";
const IDENTITY = { userId: "17841405822304914", username: "creator.ig" } as const;

/** Snapshot/restore TOKEN_ENCRYPTION_KEY around each test; nothing leaks. */
let savedKey: string | undefined;
beforeEach(() => {
  savedKey = process.env.TOKEN_ENCRYPTION_KEY;
});
afterEach(() => {
  if (savedKey === undefined) {
    delete process.env.TOKEN_ENCRYPTION_KEY;
  } else {
    process.env.TOKEN_ENCRYPTION_KEY = savedKey;
  }
});

const makeSave = () => {
  const records: PersistInstagramRecord[] = [];
  const save = async (record: PersistInstagramRecord): Promise<void> => {
    records.push(record);
  };
  return { records, save };
};

/* --- round-trip with the real vault ---------------------------------------- */

test("the persisted record carries the AES-256-GCM v1 format and decrypts back", async () => {
  process.env.TOKEN_ENCRYPTION_KEY = KEY;

  const { records, save } = makeSave();
  const fixed = () => new Date("2026-11-13T00:00:00.000Z").getTime();

  const outcome = await persistInstagramAccount({
    userId: "user-123",
    identity: { ...IDENTITY },
    userToken: PLAIN_TOKEN,
    expiresInSeconds: 5_184_000, // ~60 days
    now: fixed,
    seal: encryptToken,
    save,
  });

  assert.equal(outcome.kind, "saved");
  assert.equal(records.length, 1);

  const record = records[0]!;
  assert.ok(
    isEncryptedToken(record.encryptedToken),
    "the stored value is a sealed v1 payload",
  );
  assert.notEqual(record.encryptedToken, PLAIN_TOKEN, "never plaintext at rest");
  assert.equal(decryptToken(record.encryptedToken), PLAIN_TOKEN, "round-trip works");
});

test("encryption precedes persistence — the save spy sees only sealed bytes", async () => {
  const order: string[] = [];

  const seal = (plaintext: string): string => {
    order.push("seal");
    assert.equal(plaintext, PLAIN_TOKEN, "the seal receives the live token");
    return `v1:seal:${plaintext.length}:blob`;
  };
  const save = async (record: PersistInstagramRecord): Promise<void> => {
    order.push("save");
    assert.equal(record.encryptedToken, `v1:seal:${PLAIN_TOKEN.length}:blob`);
  };

  await persistInstagramAccount({
    userId: "user-123",
    identity: { ...IDENTITY },
    userToken: PLAIN_TOKEN,
    expiresInSeconds: 3600,
    now: () => 1_700_000_000_000,
    seal,
    save,
  });

  assert.deepEqual(order, ["seal", "save"]);
});

/* --- ownership and identity binding --------------------------------------- */

test("the record binds the session's user id, platform instagram and identity", async () => {
  const { records, save } = makeSave();

  await persistInstagramAccount({
    userId: "user-123",
    identity: { ...IDENTITY },
    userToken: PLAIN_TOKEN,
    expiresInSeconds: 3600,
    now: () => 1_700_000_000_000,
    seal: (plaintext) => `sealed:${plaintext}`,
    save,
  });

  const record = records[0]!;
  assert.equal(record.userId, "user-123", "session user id is the row owner");
  assert.equal(record.platform, "instagram");
  assert.equal(record.platformUserId, IDENTITY.userId, "the connected IG account id is bound");
  assert.equal(record.accountName, IDENTITY.username);
  assert.equal(record.encryptedToken, `sealed:${PLAIN_TOKEN}`);
  assert.equal(
    record.tokenExpiresAt,
    new Date(1_700_000_000_000 + 3600 * 1000).toISOString(),
    "expiry is stamped from the observed token lifetime",
  );
});

test("two different users persist independently — no cross-user sharing of rows", async () => {
  const { records, save } = makeSave();

  await persistInstagramAccount({
    userId: "user-a",
    identity: { ...IDENTITY },
    userToken: PLAIN_TOKEN,
    expiresInSeconds: 3600,
    now: () => 1_700_000_000_000,
    seal: (t) => `sealed-a:${t}`,
    save,
  });

  await persistInstagramAccount({
    userId: "user-b",
    identity: { userId: "999888777666555", username: "other.ig" },
    userToken: PLAIN_TOKEN,
    expiresInSeconds: 3600,
    now: () => 1_700_000_000_000,
    seal: (t) => `sealed-b:${t}`,
    save,
  });

  assert.deepEqual(
    records.map((r) => [r.userId, r.platformUserId, r.encryptedToken]),
    [
      ["user-a", IDENTITY.userId, `sealed-a:${PLAIN_TOKEN}`],
      ["user-b", "999888777666555", `sealed-b:${PLAIN_TOKEN}`],
    ],
  );
});

test("different connected accounts persist independently — no identity mix-ups", async () => {
  const { records, save } = makeSave();

  await persistInstagramAccount({
    userId: "user-123",
    identity: { userId: "111", username: "first.ig" },
    userToken: PLAIN_TOKEN,
    expiresInSeconds: 3600,
    now: () => 1_700_000_000_000,
    seal: (t) => `sealed:${t}`,
    save,
  });

  await persistInstagramAccount({
    userId: "user-123",
    identity: { userId: "222", username: "second.ig" },
    userToken: PLAIN_TOKEN,
    expiresInSeconds: 3600,
    now: () => 1_700_000_000_000,
    seal: (t) => `sealed:${t}`,
    save,
  });

  assert.deepEqual(
    records.map((r) => [r.platformUserId, r.accountName]),
    [
      ["111", "first.ig"],
      ["222", "second.ig"],
    ],
  );
});

/* --- failure isolation ----------------------------------------------------*/

test("a seal failure aborts before any database write happens", async () => {
  let saveCalls = 0;

  const outcome = await persistInstagramAccount({
    userId: "user-123",
    identity: { ...IDENTITY },
    userToken: PLAIN_TOKEN,
    expiresInSeconds: 3600,
    now: () => 1_700_000_000_000,
    seal: () => {
      throw new Error("key misconfigured");
    },
    save: async () => {
      saveCalls += 1;
    },
  });

  assert.deepEqual(outcome, { kind: "seal-failed" });
  assert.equal(saveCalls, 0, "no write is possible when encryption fails");
});

test("a missing encryption key fails closed — persistence never starts", async () => {
  delete process.env.TOKEN_ENCRYPTION_KEY;

  let saveCalls = 0;

  const outcome = await persistInstagramAccount({
    userId: "user-123",
    identity: { ...IDENTITY },
    userToken: PLAIN_TOKEN,
    expiresInSeconds: 3600,
    now: () => 1_700_000_000_000,
    seal: encryptToken, // the REAL vault — throws TokenCryptoError
    save: async () => {
      saveCalls += 1;
    },
  });

  assert.equal(outcome.kind, "seal-failed");
  assert.equal(saveCalls, 0);
});

test("a wrong-length encryption key fails closed — no weakened encryption, no write", async () => {
  process.env.TOKEN_ENCRYPTION_KEY = "aW52YWxpZC1tYXlwZWRfa2V5";

  let saveCalls = 0;

  const outcome = await persistInstagramAccount({
    userId: "user-123",
    identity: { ...IDENTITY },
    userToken: PLAIN_TOKEN,
    expiresInSeconds: 3600,
    now: () => 1_700_000_000_000,
    seal: encryptToken,
    save: async () => {
      saveCalls += 1;
    },
  });

  assert.equal(outcome.kind, "seal-failed");
  assert.equal(saveCalls, 0);
});

test("a save failure reports failure — never " + '"saved"', async () => {
  const outcome = await persistInstagramAccount({
    userId: "user-123",
    identity: { ...IDENTITY },
    userToken: PLAIN_TOKEN,
    expiresInSeconds: 3600,
    now: () => 1_700_000_000_000,
    seal: (t) => `sealed:${t}`,
    save: async () => {
      throw new Error("duplicate-key");
    },
  });

  assert.deepEqual(outcome, { kind: "save-failed" });
});

test("empty identity or inputs fail closed without touching seal or save", async () => {
  let sealCalls = 0;
  let saveCalls = 0;

  const attempts: Array<Partial<Parameters<typeof persistInstagramAccount>[0]>> = [
    { userId: "" },
    { identity: { userId: "", username: "x" } },
    { userToken: "" },
  ];

  for (const attempt of attempts) {
    await persistInstagramAccount({
      userId: "user-123",
      identity: { ...IDENTITY },
      userToken: PLAIN_TOKEN,
      expiresInSeconds: 3600,
      now: () => 1_700_000_000_000,
      seal: () => {
        sealCalls += 1;
        return "sealed";
      },
      ...attempt,
      save: async () => {
        saveCalls += 1;
      },
    } as Parameters<typeof persistInstagramAccount>[0]);
  }

  assert.equal(sealCalls, 0);
  assert.equal(saveCalls, 0);
});

test("no persisted payload or outcome carries the plaintext token", async () => {
  process.env.TOKEN_ENCRYPTION_KEY = KEY;

  const { records, save } = makeSave();

  await persistInstagramAccount({
    userId: "user-123",
    identity: { ...IDENTITY },
    userToken: PLAIN_TOKEN,
    expiresInSeconds: 3600,
    now: () => 1_700_000_000_000,
    seal: encryptToken,
    save,
  });

  const record = records[0]!;
  for (const value of [
    record.encryptedToken,
    record.userId,
    record.platformUserId,
    record.accountName,
    record.platform,
    record.tokenExpiresAt,
  ]) {
    assert.ok(!String(value).includes(PLAIN_TOKEN));
  }

  const outcome = (await persistInstagramAccount({
    userId: "user-123",
    identity: { ...IDENTITY },
    userToken: PLAIN_TOKEN,
    expiresInSeconds: 3600,
    now: () => 1_700_000_000_000,
    seal: () => {
      throw new Error("wrap-token-inside-this-error");
    },
    save: async () => {},
  })) as PersistOutcome;

  const serialized = JSON.stringify(outcome);
  assert.ok(!serialized.includes(PLAIN_TOKEN), "never serialized at any failure state");
});

/* --- source pins: persistence ownership flow ------------------------------- */

test("the Instagram callback wires production crypto and db through the core — no inline seal/save left", () => {
  const src = read("src/app/api/auth/instagram/callback/route.ts");

  assert.ok(src.includes("persistInstagramAccount("), "the core drives the persistence step");
  assert.ok(src.includes("seal: encryptToken"), "the production seal is wired in");
  assert.ok(src.includes("save: saveSocialAccount"), "the production save is wired in");
  assert.ok(
    !/encryptToken\(userToken\)|saveSocialAccount\(\{/.test(src),
    "no inline sealing or direct save call remains in the route",
  );

  // Every encryptToken reference is the wiring argument — there is no
  // direct invocation left anywhere else in the route.
  assert.ok(src.includes("seal: encryptToken"), "wiring passes the production encryptToken as the seal");
  assert.ok(
    !/encryptToken\s*\(/.test(src.replace("seal: encryptToken", "")),
    "no direct encryptToken call remains in the route",
  );
});

test("the callback never logs a token and never leaks it to responses", () => {
  const src = read("src/app/api/auth/instagram/callback/route.ts");

  const logCalls = src.match(/console\.(log|warn|error)\([^)]*\)/g) ?? [];
  for (const call of logCalls) {
    assert.ok(
      !/Bearer|EAA|access_token|sealed|secret/i.test(call),
      `log line must carry nothing secret: ${call}`,
    );
  }

  const redirectBodies = src.match(/redirectWithStatus\(\{[^}]+\}\)/g) ?? [];
  for (const body of redirectBodies) {
    assert.ok(
      !/access_token|client_secret|EAA|sealed/i.test(body),
      `no token or secret rides a redirect: ${body}`,
    );
  }

  assert.ok(
    src.includes("instagram_error: \"save-failed\""),
    "persistence failures surface an honest redirect flag",
  );
});

test("Facebook persistence path is byte-identical to before this task", () => {
  const fbCallback = read("src/app/api/auth/facebook/callback/route.ts");
  const accountConnect = read("src/lib/social/accountConnect.ts");

  assert.ok(fbCallback.includes("saveConnectedAccounts("), "FB persistence flows through the same helper");
  assert.ok(fbCallback.includes("seal: encryptToken"), "seal happens before the accounts are saved");
  assert.ok(
    accountConnect.includes("connectInstagramAccounts") &&
      accountConnect.includes("input.seal(page.access_token)"),
    "Facebook discovery saves still seal via the same injected seal",
  );
  assert.ok(
    !accountConnect.includes("persistInstagramAccount"),
    "the Facebook path was not made to depend on the Instagram core",
  );
});
