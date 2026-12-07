/**
 * Task 26 — cross-user isolation: user A can never access, modify,
 * delete or publish user B's data (and vice versa).
 *
 * Two distinct identities (USER_A / USER_B) run through every isolation
 * surface:
 *
 *   - behavioural: the REAL pure modules — resolveUserId,
 *     resolvePublishLogsRequest, oauthBindingMatches,
 *     validateAccountSelection, saveConnectedAccounts — driven with
 *     injected fakes. No database, no network, no secrets, no
 *     production access of any kind (the route modules cannot be
 *     loaded here anyway: @/lib/db opens a connection at import);
 *   - wiring: source scans of the routes and DB helpers for the parts
 *     that live in SQL text (the established house pattern).
 *
 * Covered, per instruction: scheduled-post GET (3), POST account
 * ownership (4), PATCH/DELETE against foreign ids (5), publish-log
 * isolation (6), social-account listing (7), Facebook OAuth
 * session-binding (8), unauthenticated fail-closed (9), foreign ≡
 * nonexistent answers (10), no client-supplied identity override (11),
 * user-scoped queries and mutations (12), cron kept separate on
 * CRON_SECRET (13).
 *
 * Sibling suites own the deep per-handler ordering pins (route-identity,
 * scheduler-write-security, oauth-session-binding, publish-logs-request);
 * this file is the two-user census that ties them together.
 *
 * Run on Node's built-in test runner — no framework, no network, no DB.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { resolveUserId } from "../src/lib/server/session.ts";
import type {
  AuthSessionResult,
  SessionApi,
} from "../src/lib/server/authSession.ts";
import {
  resolvePublishLogsRequest,
  type PublishLogsDeps,
} from "../src/lib/social/publishLogsRequest.ts";
import { oauthBindingMatches } from "../src/lib/social/oauthState.ts";
import { validateAccountSelection } from "../src/lib/social/scheduledPostRequest.ts";
import { saveConnectedAccounts } from "../src/lib/social/accountConnect.ts";
import type { SaveSocialAccountInput } from "../src/lib/db/social-accounts.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

function read(relativePath: string): string {
  return readFileSync(path.join(ROOT, relativePath), "utf8");
}

/* --- fixtures: two distinct users, fully isolated -------------------------- */

const USER_A = "isolation-user-alpha";
const USER_B = "isolation-user-bravo";

const POST_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const POST_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const POST_GONE = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

/** A validated session shaped exactly like better-auth's own result. */
function sessionFor(id: string, name: string): AuthSessionResult {
  return {
    session: {
      id: `session-${id}`,
      token: `server-token-${id}`,
      userId: id,
      expiresAt: new Date("2030-01-01T00:00:00.000Z"),
      createdAt: new Date("2029-12-01T00:00:00.000Z"),
      updatedAt: new Date("2029-12-01T00:00:00.000Z"),
    },
    user: {
      id,
      name,
      email: `${name.toLowerCase()}@example.com`,
      emailVerified: true,
      createdAt: new Date("2029-12-01T00:00:00.000Z"),
      updatedAt: new Date("2029-12-01T00:00:00.000Z"),
      image: null,
    },
  } satisfies AuthSessionResult;
}

/** A stand-in reader that serves each user only their own session. */
const twoUserReader: SessionApi = {
  async getSession({ headers }) {
    const cookie = headers.get("cookie") ?? "";
    if (cookie.includes("sid=alpha")) return sessionFor(USER_A, "Alpha");
    if (cookie.includes("sid=bravo")) return sessionFor(USER_B, "Bravo");
    return null;
  },
};

/* --- route sources (the wiring half) -------------------------------------- */

const SCHED = read("src/app/api/scheduled-posts/route.ts");
const ID = read("src/app/api/scheduled-posts/[id]/route.ts");
const SOCIAL_ACCOUNTS = read("src/app/api/social-accounts/route.ts");
const FB_START = read("src/app/api/auth/facebook/route.ts");
const FB_CALLBACK = read("src/app/api/auth/facebook/callback/route.ts");
const SESSION_ROUTE = read("src/app/api/session/route.ts");

const GET_AT = SCHED.indexOf("export async function GET");
const POST_AT = SCHED.indexOf("export async function POST");
const PATCH_AT = ID.indexOf("export async function PATCH");
const DELETE_AT = ID.indexOf("export async function DELETE");

assert.ok(GET_AT >= 0 && POST_AT > GET_AT, "scheduled-posts GET + POST exist");
assert.ok(PATCH_AT >= 0 && DELETE_AT > PATCH_AT, "[id] PATCH + DELETE exist");

const GET = SCHED.slice(GET_AT, POST_AT);
const POST = SCHED.slice(POST_AT);
const PATCH = ID.slice(PATCH_AT, DELETE_AT);
const DELETE = ID.slice(DELETE_AT);

/** Every route that carries a browser-session identity. */
const IDENTITY_FILES = [
  "src/app/api/publish-logs/route.ts",
  "src/app/api/social-accounts/route.ts",
  "src/app/api/scheduled-posts/route.ts",
  "src/app/api/scheduled-posts/[id]/route.ts",
  "src/app/api/auth/facebook/route.ts",
  "src/app/api/auth/facebook/callback/route.ts",
];

const IDENTITY_HEADER = /headers\.get\(\s*["'][^"']*(user|identity|auth)[^"']*["']/i;

/* --- 2 + 11: identity is the session, per user, with no override ---------- */

test("two users resolve to their own identity — no bleed, no spoof", async () => {
  const alpha = new Headers({ cookie: "sid=alpha" });
  const bravo = new Headers({ cookie: "sid=bravo" });

  assert.equal(await resolveUserId(alpha, twoUserReader), USER_A);
  assert.equal(await resolveUserId(bravo, twoUserReader), USER_B);
  // Repeating either call still yields the same owner — nothing caches
  // the previous caller's id between requests.
  assert.equal(await resolveUserId(alpha, twoUserReader), USER_A);
  assert.equal(await resolveUserId(bravo, twoUserReader), USER_B);

  // No session at all: null — neither id can be conjured.
  assert.equal(await resolveUserId(new Headers(), twoUserReader), null);

  // A's request carrying B's identity headers still resolves to A: the
  // session wins over every client-controlled channel.
  const spoofed = new Headers({
    cookie: "sid=alpha",
    "x-user-id": USER_B,
    authorization: `Bearer ${USER_B}`,
  });
  assert.equal(await resolveUserId(spoofed, twoUserReader), USER_A);
});

test("no route assigns userId from anywhere except the session reader", () => {
  const assignment = /\buserId\s*=(?!=)/g;

  for (const file of IDENTITY_FILES) {
    const source = read(file);
    let matches = 0;
    let match: RegExpExecArray | null;

    assignment.lastIndex = 0;
    while ((match = assignment.exec(source)) !== null) {
      matches += 1;
      // Every assignment to userId must resolve the session within the
      // same statement — a body/query/header value never reaches it.
      const statement = source.slice(match.index, match.index + 160);
      assert.ok(
        statement.includes("resolveUserId"),
        `${file}: userId is assigned only from resolveUserId (saw: ${statement.trim().slice(0, 70)})`,
      );
    }

    assert.ok(matches >= 1, `${file} resolves an identity`);
    assert.equal(source.match(IDENTITY_HEADER), null, `${file}: no identity header read`);
    assert.equal(
      source.match(/searchParams\.get\(\s*["']user/i),
      null,
      `${file}: no user id from the query string`,
    );
  }

  // The session endpoint uses the reader directly and reads no header
  // name of its own — its401 shape is pinned by auth-login-logout tests.
  assert.ok(SESSION_ROUTE.includes("resolveAuthSession(request.headers)"));
  assert.equal(SESSION_ROUTE.match(IDENTITY_HEADER), null, "session route reads no identity header");
});

test("client bodies carry fields, never identity", () => {
  // The only fields either write handler reads out of a body — no
  // user_id key exists to send, and status is refused by own-key
  // presence far above (Task 14).
  assert.ok(
    POST.includes(
      "const { content, media_url, scheduled_at, social_account_id } = body ?? {};",
    ),
    "POST reads exactly four fields",
  );
  assert.ok(
    PATCH.includes("const { content, scheduled_at, media_url } = body;"),
    "PATCH reads exactly three fields",
  );

  for (const [name, handler] of [
    ["POST", POST],
    ["PATCH", PATCH],
  ] as const) {
    assert.equal(
      handler.match(/\buser_id\s*:/),
      null,
      `${name}: no user_id key is ever accepted from the body`,
    );
  }
});

/* --- 9: unauthenticated callers fail closed ------------------------------- */

test("unauthenticated callers are refused on every data-bearing route", () => {
  const census: Array<[file: string, identity: string, refusal: string]> = [
    [
      "src/app/api/publish-logs/route.ts",
      "await resolveUserId(request.headers)",
      "status: 401",
    ],
    [
      "src/app/api/social-accounts/route.ts",
      "await resolveUserId(request.headers)",
      "status: 401",
    ],
    [
      "src/app/api/scheduled-posts/route.ts",
      "await resolveUserId(request.headers)",
      "status: 401",
    ],
    [
      "src/app/api/scheduled-posts/[id]/route.ts",
      "await resolveUserId(request.headers)",
      "status: 401",
    ],
    [
      "src/app/api/auth/facebook/route.ts",
      "await resolveUserId(request.headers)",
      'case "unauthenticated":',
    ],
    [
      "src/app/api/auth/facebook/callback/route.ts",
      "await resolveUserId(request.headers)",
      'fb_error: "auth-required"',
    ],
    [
      "src/app/api/session/route.ts",
      "resolveAuthSession(request.headers)",
      "status: 401",
    ],
  ];

  for (const [file, identity, refusal] of census) {
    const source = read(file);
    const identityAt = source.indexOf(identity);
    const refusalAt = source.indexOf(refusal);

    assert.ok(identityAt >= 0, `${file} resolves the session identity`);
    assert.ok(refusalAt > identityAt, `${file}: refuses (no session) before any work`);
  }

  // Logout is deliberately NOT in the census: signing out without a
  // session is an idempotent success (Task 22) and touches no owned row.
});

/* --- 3: scheduled-post GET isolation -------------------------------------- */

test("GET /api/scheduled-posts returns only the session user's rows", () => {
  assert.ok(GET.includes("await resolveUserId(request.headers)"));
  assert.ok(GET.includes("userId === null"), "null identity refused");
  assert.ok(
    GET.includes("WHERE user_id = ${userId}"),
    "the single read is filtered by the session id",
  );
  assert.equal(
    GET.split("FROM scheduled_posts").length - 1,
    1,
    "one table read, always user-filtered",
  );
  assert.ok(!GET.includes("searchParams"), "no query-driven filter or identity");
});

/* --- 4: POST account ownership -------------------------------------------- */

test("POST can only attach an account the same user owns, and writes their own id", () => {
  // One lookup, with BOTH predicates in the same statement: a matching
  // id without ownership can never satisfy it.
  const lookupAt = POST.indexOf("WHERE id = ${social_account_id}::uuid");
  const ownerAt = POST.indexOf("AND user_id = ${userId}");
  assert.ok(lookupAt > 0, "the account is looked up by id");
  assert.ok(ownerAt > lookupAt, "and by the caller's user_id in the same query");

  // INSERT columns: the session id is the first value; the body's four
  // fields are the only client input.
  const columnsAt = POST.indexOf(
    "(user_id, content, media_url, scheduled_at, social_account_id)",
  );
  assert.ok(columnsAt > 0, "explicit INSERT column list");
  const valuesAt = POST.indexOf("VALUES (", columnsAt);
  assert.ok(valuesAt > columnsAt, "VALUES follows the columns");
  assert.ok(
    POST.slice(valuesAt, valuesAt + 80).includes("${userId}"),
    "the first value is the session id",
  );

  // The gate answers ONE refusal for a stranger's account and a
  // nonexistent one — the scoped lookup produces null for both.
  assert.deepEqual(validateAccountSelection(null), {
    ok: false,
    message: "The selected social account was not found.",
  });
  // A facebook row — which only the scoped lookup can hand back for the
  // caller — still passes; other platforms keep their honest refusal.
  assert.equal(validateAccountSelection({ platform: "facebook" }).ok, true);
  assert.equal(validateAccountSelection({ platform: "instagram" }).ok, false);
});

/* --- 5 + 10: PATCH / DELETE against foreign ids ---------------------------- */

test("PATCH and DELETE are pinned to the caller; foreign and unknown are one answer", () => {
  // PATCH: the UPDATE and the ownership re-check are both filtered;
  // the pending gate and its atomic placement are preserved.
  assert.equal(
    PATCH.split("AND user_id = ${userId}").length - 1,
    2,
    "UPDATE + miss-classification re-check, both user-scoped",
  );
  assert.ok(PATCH.includes("AND status = 'pending'"), "pending-only preserved");

  // The SET clause can carry nothing but the three editable fields —
  // no identity and no account re-pointing is writable.
  const setClause = PATCH.slice(
    PATCH.indexOf("SET"),
    PATCH.indexOf("WHERE id = ${id}::uuid"),
  );
  assert.ok(setClause.length > 0, "SET clause found");
  assert.ok(!setClause.includes("user_id"), "no identity field in SET");
  assert.ok(!setClause.includes("social_account_id"), "no account re-pointing in SET");

  // DELETE: one statement, both predicates.
  assert.ok(DELETE.includes("DELETE FROM scheduled_posts"));
  assert.ok(DELETE.includes("AND user_id = ${userId}"));

  // One honest answer for foreign and unknown ids in both handlers —
  // and no wording anywhere that could confirm a stranger's row exists.
  for (const [name, handler] of [
    ["PATCH", PATCH],
    ["DELETE", DELETE],
  ] as const) {
    assert.equal(
      handler.split('"Post not found"').length - 1,
      1,
      `${name}: exactly one 404 message for every miss`,
    );
    assert.equal(
      handler.match(/not (?:yours|authorized)|Forbidden|permission denied/i),
      null,
      `${name}: no ownership-revealing wording`,
    );
  }
  // 409 exists only for an OWNED row that is simply no longer pending;
  // DELETE never distinguishes state at all.
  assert.ok(PATCH.includes("Only pending posts can be edited"));
  assert.ok(!DELETE.includes("status: 409"));
});

/* --- 6 + 10: publish-log access isolation (behavioural) ------------------- */

test("publish logs: each user reads only their own history; foreign ≡ unknown", async () => {
  const OWNERSHIP: Record<string, string> = {
    [POST_A]: USER_A,
    [POST_B]: USER_B,
  };
  const HISTORY: Record<string, unknown[]> = {
    [POST_A]: [{ id: "log-a", published: true }],
    [POST_B]: [{ id: "log-b", published: false }],
  };

  const ownershipQueries: Array<[postId: string, userId: string]> = [];
  const logReads: string[] = [];

  const deps: PublishLogsDeps = {
    getOwnedPost: async (postId, userId) => {
      ownershipQueries.push([postId, userId]);
      return OWNERSHIP[postId] === userId ? { id: postId } : null;
    },
    getLogs: async (postId) => {
      logReads.push(postId);
      return HISTORY[postId] ?? [];
    },
  };

  // Each user reads their own post — their own logs, no bleed.
  const ownA = await resolvePublishLogsRequest(POST_A, USER_A, deps);
  assert.equal(ownA.status, 200);
  assert.deepEqual(ownA.body, { success: true, logs: [{ id: "log-a", published: true }] });

  const ownB = await resolvePublishLogsRequest(POST_B, USER_B, deps);
  assert.equal(ownB.status, 200);
  assert.deepEqual(ownB.body, { success: true, logs: [{ id: "log-b", published: false }] });

  // Crossed requests are refused, and the logs are never read for them.
  const aOnB = await resolvePublishLogsRequest(POST_B, USER_A, deps);
  const bOnA = await resolvePublishLogsRequest(POST_A, USER_B, deps);
  assert.equal(aOnB.status, 404);
  assert.equal(bOnA.status, 404);

  // Foreign and nonexistent are byte-identical answers: no oracle.
  const aOnGone = await resolvePublishLogsRequest(POST_GONE, USER_A, deps);
  assert.equal(aOnGone.status, 404);
  assert.deepEqual(aOnB.body, aOnGone.body, "foreign ≡ nonexistent");

  // Exactly the two successes ever reached the log read, and every
  // ownership query carried the CALLER's id.
  assert.deepEqual(logReads, [POST_A, POST_B]);
  assert.deepEqual(ownershipQueries.at(-1), [POST_GONE, USER_A]);
  for (const [, userId] of ownershipQueries) {
    assert.ok(userId === USER_A || userId === USER_B, "always a real caller id");
  }
});

/* --- 7: social-account listing isolation ---------------------------------- */

test("social accounts: only the caller's rows, and never token material", () => {
  assert.ok(SOCIAL_ACCOUNTS.includes("await resolveUserId(request.headers)"));
  assert.ok(SOCIAL_ACCOUNTS.includes("userId === null"), "null identity refused");
  assert.ok(
    SOCIAL_ACCOUNTS.includes("getSocialAccounts(userId)"),
    "the session id is what the query receives",
  );
  assert.ok(
    read("src/lib/db/social-accounts.ts").includes("WHERE user_id = ${userId}"),
    "the helper query itself is user-filtered",
  );

  // The response is an explicit allowlist — sealed tokens cannot ride
  // along even though the helper selects the full row.
  assert.ok(SOCIAL_ACCOUNTS.includes("accounts.map((row) =>"));
  assert.ok(!SOCIAL_ACCOUNTS.includes("encrypted_token"), "no token column in the response");
  assert.ok(!SOCIAL_ACCOUNTS.includes("encryptedToken"), "no token field in the response");

  // Task 31R (M2): every field the client may see is named explicitly,
  // and the token column is absent BY NAME — a regression that adds it
  // to the map fails here instead of shipping token material to browsers.
  for (const field of [
    "id: row.id",
    "platform: row.platform",
    "platform_user_id: row.platform_user_id",
    "account_name: row.account_name",
    "token_expires_at: row.token_expires_at",
    "created_at: row.created_at",
  ]) {
    assert.ok(SOCIAL_ACCOUNTS.includes(field), `allowlisted field: ${field}`);
  }
  assert.ok(
    !SOCIAL_ACCOUNTS.includes("access_token"),
    "M2: the access_token column is never serialised to the client",
  );
});

/* --- 8: Facebook OAuth session-binding isolation --------------------------- */

test("OAuth binding: A's connect flow can never complete under B's session", () => {
  // Behavioural: each binding matches only its own session.
  assert.equal(oauthBindingMatches(USER_A, USER_A), true);
  assert.equal(oauthBindingMatches(USER_B, USER_B), true);
  assert.equal(oauthBindingMatches(USER_A, USER_B), false, "A's binding under B's session");
  assert.equal(oauthBindingMatches(USER_B, USER_A), false, "B's binding under A's session");
  // An expired/absent binding fails under any session.
  assert.equal(oauthBindingMatches(undefined, USER_B), false);
  assert.equal(oauthBindingMatches("", USER_A), false);

  // Wiring: the start stores the session id as the binding, and the
  // callback compares it against ITS OWN session before any Facebook
  // work (positions pinned in oauth-session-binding.test.ts).
  assert.ok(
    FB_START.includes(
      'response.cookies.set("facebook_oauth_binding", outcome.binding, outcome.cookie)',
    ),
    "start binds the attempt to the session that began it",
  );
  assert.ok(
    FB_CALLBACK.includes("oauthBindingMatches(binding, userId)"),
    "callback compares binding to its own session id",
  );
});

/* --- 12: queries and mutations are user-scoped ---------------------------- */

test("user-scoped helpers filter by user_id; system helpers are reachable from cron alone", () => {
  const accounts = read("src/lib/db/social-accounts.ts");
  const posts = read("src/lib/db/scheduled-posts.ts");
  const logs = read("src/lib/db/publish-logs.ts");

  // The helpers a user route may call carry the filter in their SQL.
  assert.ok(accounts.includes("WHERE user_id = ${userId}"), "getSocialAccounts");
  assert.ok(posts.includes("WHERE user_id = ${userId}"), "getScheduledPosts");
  assert.ok(
    posts.includes("AND user_id = ${userId}"),
    "getOwnedScheduledPost adds ownership to the id match",
  );
  // Publish logs are keyed by post id, but only reachable AFTER the
  // ownership gate — proven behaviourally in the two-user test above.
  assert.ok(logs.includes("WHERE scheduled_post_id = ${postId}"), "logs by post id");

  // System helpers carry NO user filter by design (they run as the
  // platform for the cron tick): their ONLY importer may be the cron
  // route, which authenticates with CRON_SECRET instead.
  const SYSTEM_HELPERS = [
    "getDueScheduledPosts(",
    "claimScheduledPost(",
    "getSocialAccount(",
    "insertPublishLog(",
    "setScheduledPostStatus(",
    "getPublishingPostIds(",
  ];
  const cron = read("src/app/api/cron/publish/route.ts");

  for (const call of SYSTEM_HELPERS) {
    assert.ok(cron.includes(call), `cron wires ${call}`);
    for (const file of IDENTITY_FILES) {
      assert.ok(!read(file).includes(call), `${file} must never call ${call}`);
    }
  }
});

test("account saves always carry the caller's id — A's saves never land under B", async () => {
  const saved: SaveSocialAccountInput[] = [];
  const EXPIRES = "2026-12-31T00:00:00.000Z";

  const inputFor = (userId: string) => ({
    pages: [{ id: "111", name: "Page One", access_token: "fb-token-1" }],
    userId,
    tokenExpiresAt: EXPIRES,
    instagramEnabled: false,
    userToken: "user-token-value",
    appsecretProof: "proof-value",
    seal: (plaintext: string) => `sealed:${plaintext}`,
    save: async (row: SaveSocialAccountInput) => {
      saved.push(row);
      return row;
    },
  });

  await saveConnectedAccounts(inputFor(USER_A));
  await saveConnectedAccounts(inputFor(USER_B));

  assert.equal(saved.length, 2, "one row per page per connect");
  assert.equal(saved[0]!.userId, USER_A, "first connect saves under A");
  assert.equal(saved[1]!.userId, USER_B, "second connect saves under B");
  for (const row of saved) {
    assert.ok(
      row.userId === USER_A || row.userId === USER_B,
      "every mutation carries a real caller id",
    );
  }
});

/* --- 13: cron stays outside browser sessions ------------------------------ */

test("cron publishing authenticates with CRON_SECRET, never a browser session", () => {
  const cron = read("src/app/api/cron/publish/route.ts");

  assert.ok(cron.includes("process.env.CRON_SECRET"), "secret auth, fail-closed");
  assert.ok(cron.includes("authoriseCron("), "auth helper runs first (cron suite)");
  assert.ok(!cron.includes("resolveUserId"), "the system tick resolves no session");
  assert.ok(
    !cron.includes('from "@/lib/server/session"'),
    "no session module import in the tick",
  );

  // And no browser-facing route ever reads the cron secret — the two
  // auth domains cannot substitute for each other.
  for (const file of IDENTITY_FILES) {
    assert.ok(!read(file).includes("CRON_SECRET"), `${file} stays session-scoped`);
  }
  assert.ok(!SESSION_ROUTE.includes("CRON_SECRET"), "session route stays session-scoped");
});
