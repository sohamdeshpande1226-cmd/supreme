/**
 * Focused security tests for the scheduler APIs (Task 24): real identity,
 * ownership scoping and Origin/CSRF protection on every write.
 *
 * Contracts under test:
 *   - Origin gate: POST, PATCH and DELETE run requestGuard.evaluateOrigin
 *     FIRST — before the rate limit spends quota, before identity
 *     resolution, before body parsing and before any SQL — and answer 403
 *     under the SHARED policy (exact ALLOWED_ORIGINS match, development
 *     loopback, or production same-origin; a missing Origin means a
 *     non-browser client and passes, by that same policy). The policy
 *     itself is pinned exhaustively in tests/request-guard.test.ts.
 *   - Identity: every handler awaits resolveUserId and refuses 401 —
 *     before any SQL — when the session yields null. No fallback id.
 *   - Ownership: every scheduler read/write statement is scoped by
 *     user_id, so a cross-user id reads, updates and deletes nothing and
 *     answers the same 404 as an unknown id (no id-probing oracle).
 *   - Preserved behaviour: rate limiters, the validation order, the
 *     atomic claim and the 409-only-for-owned rule all remain (their
 *     dedicated suites pin the details; here we pin that the new gate
 *     displaced none of them).
 *   - UI compatibility: the studio scheduler calls stay same-origin and
 *     never supply an identity header (the session cookie rides along).
 *
 * Route modules import the `@/*` alias and `@/lib/db`, so the plain Node
 * test runner reads their sources as text — the established pattern for
 * every scheduler route suite.
 *
 * Run on Node's built-in test runner — no framework, no network, no DB.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

function read(relativePath: string): string {
  return readFileSync(path.join(ROOT, relativePath), "utf8");
}

const SCHED = read("src/app/api/scheduled-posts/route.ts");
const ID = read("src/app/api/scheduled-posts/[id]/route.ts");
const PUBLISH_LOGS = read("src/app/api/publish-logs/route.ts");
const SOCIAL_ACCOUNTS = read("src/app/api/social-accounts/route.ts");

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

const WRITERS: Array<[name: string, handler: string]> = [
  ["POST", POST],
  ["PATCH", PATCH],
  ["DELETE", DELETE],
];

const ORIGIN_MESSAGE = "This origin is not allowed to use the scheduler API.";

/* --- Origin / CSRF ---------------------------------------------------------- */

test("write handlers run the shared Origin gate first", () => {
  for (const [name, handler] of WRITERS) {
    const originAt = handler.indexOf("evaluateOrigin");
    const quotaAt = handler.indexOf(".check(");
    const identityAt = handler.indexOf("resolveUserId(request.headers)");
    const jsonAt = handler.indexOf("request.json()");
    const sqlAt = handler.indexOf("sql`");

    assert.ok(originAt > 0, `${name}: evaluateOrigin is called`);
    assert.ok(quotaAt > originAt, `${name}: origin reject spends no quota`);
    assert.ok(identityAt > originAt, `${name}: origin before identity`);
    assert.ok(sqlAt > originAt, `${name}: origin before any SQL`);
    if (jsonAt !== -1) {
      assert.ok(jsonAt > originAt, `${name}: origin before body parsing`);
    }
  }
});

test("the gate uses the shared policy module and its config", () => {
  // Same import as /api/chat and the Facebook start route: one policy.
  for (const [file, source] of [
    ["scheduled-posts", SCHED],
    ["scheduled-posts/[id]", ID],
  ] as const) {
    assert.ok(
      source.includes('from "@/lib/server/requestGuard"'),
      `${file}: shared request-guard import`,
    );
    assert.ok(source.includes("evaluateOrigin"), `${file}: policy function`);
  }

  for (const [name, handler] of WRITERS) {
    // Both policy inputs are forwarded: Origin decides, Host settles the
    // production same-origin fallback.
    assert.ok(
      handler.includes('origin: request.headers.get("origin")'),
      `${name}: Origin header forwarded`,
    );
    assert.ok(
      handler.includes('host: request.headers.get("host")'),
      `${name}: Host header forwarded`,
    );
    assert.ok(
      handler.includes("config: guardConfig"),
      `${name}: the same config as the route's rate limits`,
    );
  }
});

test("an untrusted origin is rejected with an honest 403", () => {
  for (const [name, handler] of WRITERS) {
    assert.ok(
      handler.includes("if (!originDecision.allowed)"),
      `${name}: rejection branch`,
    );
    assert.ok(handler.includes("status: 403"), `${name}: 403 status`);
    assert.ok(
      handler.includes(ORIGIN_MESSAGE),
      `${name}: honest, client-safe message`,
    );
  }
});

/* --- identity: 401 before any SQL ------------------------------------------- */

test("every handler refuses a null identity with 401 before SQL", () => {
  const readers: Array<[name: string, handler: string, workMarker: string]> = [
    ["GET posts", GET, "sql`"],
    ["POST", POST, "sql`"],
    ["PATCH", PATCH, "sql`"],
    ["DELETE", DELETE, "sql`"],
    ["GET publish-logs", PUBLISH_LOGS, "resolvePublishLogsRequest("],
    ["GET social-accounts", SOCIAL_ACCOUNTS, "getSocialAccounts("],
  ];

  for (const [name, handler, workMarker] of readers) {
    const identityAt = handler.indexOf("await resolveUserId(request.headers)");
    const nullAt = handler.indexOf("userId === null");
    const statusAt = handler.indexOf("status: 401");
    const workAt = handler.indexOf(workMarker);

    assert.ok(identityAt > 0, `${name}: awaits the session identity`);
    assert.ok(nullAt > identityAt, `${name}: null is detected`);
    assert.ok(statusAt > nullAt, `${name}: 401 is returned`);
    assert.ok(workAt > statusAt, `${name}: 401 precedes the work marker`);
  }
});

/* --- ownership scoping ------------------------------------------------------ */

test("every scheduler read and write is scoped to the authenticated user", () => {
  // scheduled_posts: one list read, one create, one update, one delete.
  assert.ok(GET.includes("WHERE user_id = ${userId}"), "GET lists own rows");
  assert.ok(
    POST.includes("AND user_id = ${userId}"),
    "POST ownership-checks the chosen social account",
  );
  assert.ok(
    POST.split("${userId}").length - 1 >= 2,
    "POST writes its own user_id into the INSERT",
  );
  assert.ok(PATCH.includes("AND user_id = ${userId}"), "UPDATE is user-scoped");
  assert.ok(DELETE.includes("AND user_id = ${userId}"), "DELETE is user-scoped");

  // social_accounts: the route passes the session id, the helper scopes it.
  assert.ok(
    SOCIAL_ACCOUNTS.includes("getSocialAccounts(userId)"),
    "route passes the session user id",
  );
  assert.ok(
    read("src/lib/db/social-accounts.ts").includes("WHERE user_id = ${userId}"),
    "helper query is user-scoped",
  );

  // publish-logs: the route resolves identity itself (Task 23) and hands
  // the session id to the resolver, whose ownership-before-logs order and
  // indistinguishable 404 are pinned in publish-logs-request.test.ts.
  assert.ok(PUBLISH_LOGS.includes("await resolveUserId(request.headers)"));
  assert.ok(PUBLISH_LOGS.includes("resolvePublishLogsRequest("));
});

test("cross-user ids read, update and delete nothing (consistent 404/409)", () => {
  // Unknown id and foreign id are the SAME answer in every handler.
  assert.ok(PATCH.includes('"Post not found"') && PATCH.includes("status: 404"));
  assert.ok(DELETE.includes('"Post not found"') && DELETE.includes("status: 404"));

  // 409 exists ONLY in PATCH, and only for a row the ownership lookup
  // proved is the caller's (the pending-only suite pins the full order).
  assert.ok(PATCH.includes("status: 409"));
  assert.ok(PATCH.includes("Only pending posts can be edited"));
  assert.ok(!DELETE.includes("status: 409"), "delete leaks no state distinction");

  // The account gate answers one indistinguishable message for a foreign
  // or unknown social account id (validateAccountSelection, lib suite).
  assert.ok(POST.includes("validateAccountSelection"));
});

/* --- preserved behaviour ---------------------------------------------------- */

test("the Origin gate displaced none of the existing protections", () => {
  for (const [name, handler] of WRITERS) {
    assert.ok(handler.includes(".check("), `${name}: rate limit intact`);
    assert.ok(handler.includes("status: 429"), `${name}: 429 path intact`);
  }

  // Validation order markers survive on the two validating handlers.
  for (const marker of ["statusFieldError", "contentOverLimit", "scheduleLeadError"]) {
    assert.ok(POST.includes(marker), `POST keeps ${marker}`);
    assert.ok(PATCH.includes(marker), `PATCH keeps ${marker}`);
  }

  // The atomic claim (single-statement pending -> publishing flip) is
  // untouched: one UPDATE with its own pending predicate and RETURNING.
  const DB = read("src/lib/db/scheduled-posts.ts");
  const claimAt = DB.indexOf("export async function claimScheduledPost");
  assert.ok(claimAt > 0, "claim helper exists");
  const claim = DB.slice(
    claimAt,
    DB.indexOf("export async function", claimAt + 10),
  );
  assert.ok(claim.includes("SET status = 'publishing'"), "claim flips the status");
  assert.ok(claim.includes("AND status = 'pending'"), "claim keeps its predicate");
  assert.ok(claim.includes("RETURNING *"), "claim returns the claimed row");
});

/* --- UI / API compatibility -------------------------------------------------- */

test("Facebook rows with a stale token render a Reconnect affordance (Task 36)", () => {
  const ui = read("src/components/studio/SocialScheduler.tsx");
  const logic = read("src/components/studio/schedulerLogic.ts");

  assert.ok(
    logic.includes("isAccountTokenStale("),
    "the staleness predicate is defined in the shared helper",
  );

  assert.ok(
    ui.includes("isAccountTokenStale"),
    "the panel renders the staleness predicate",
  );
  assert.ok(
    ui.includes("Reconnect"),
    "the stale row surfaces a reconnect copy",
  );
  assert.ok(
    ui.includes('href="/api/auth/facebook"'),
    "the reconnect affordance routes to the real OAuth start URL",
  );
});

test("the scheduler UI stays same-origin and never supplies identity", () => {
  const ui = read("src/components/studio/SocialScheduler.tsx");

  for (const route of ["/api/social-accounts", "/api/scheduled-posts", "/api/publish-logs"]) {
    assert.ok(ui.includes(route), `UI still calls ${route}`);
  }

  // Same-origin relative targets only — the Origin gate passes them and
  // the session cookie rides along with the default fetch credentials.
  assert.ok(!/fetch\(\s*["'`]https?:/i.test(ui), "no cross-origin fetch target");
  assert.ok(!ui.includes("x-user-id"), "client never supplies an identity header");
});

test("the connected-accounts UI renders only allowlisted identity fields (Task 31R/M3)", () => {
  const ui = read("src/components/studio/SocialScheduler.tsx");
  const logic = read("src/components/studio/schedulerLogic.ts");

  // Both account surfaces — the cards and the composer options — label
  // from the same allowlisted row shape, exactly once each.
  assert.equal(
    ui.split("{accountLabel(account)}").length - 1,
    2,
    "one label per surface: card + composer option",
  );
  // Stable identity keys, so a refresh re-renders rows rather than
  // inventing new ones.
  assert.ok(ui.includes('key={account.id}'));
  // Honesty states: an empty list says what is (not) sent anywhere, and
  // non-Facebook rows are labelled connection-only instead of postable.
  assert.ok(ui.includes("No accounts connected yet"));
  assert.ok(ui.includes("connection only, posting not available yet"));
  // The composer only ever offers the facebook-filtered subset.
  assert.ok(ui.includes("publishableAccounts.map("));
  assert.ok(logic.includes('return accounts.filter((account) => account.platform === "facebook")'));

  // The client-side account contract mirrors the server allowlist: id,
  // platform, account_name, created_at (plus, since Task 36, a non-credential
  // staleness marker token_expires_at). No credential material is ever
  // present on the client.
  const typeStart = logic.indexOf("export interface SocialAccount");
  assert.ok(typeStart > 0, "the client account type exists");
  const accountType = logic.slice(typeStart, logic.indexOf("}", typeStart));
  const declaredFields = accountType
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("//") && !line.startsWith("export interface"));

  for (const field of declaredFields) {
    if (field.startsWith("token_expires_at")) continue; // Task 36: allowlisted staleness marker
    assert.ok(!/token|secret|access/i.test(field), `client state must carry no credential field: ${field}`);
  }
  assert.deepEqual(
    declaredFields.map((field) => field.split(":")[0]),
    ["id", "platform", "account_name", "created_at?", "token_expires_at?"],
    "the complete client-visible account shape",
  );
});
