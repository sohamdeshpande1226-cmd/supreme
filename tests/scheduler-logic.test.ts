/**
 * Tests for the Social Media Scheduler's frontend logic.
 *
 * These are the contracts that keep the tool honest and beginner-safe:
 *   - request bodies match the API exactly (field names, ISO times), so a
 *     schedule can never fail for a structural reason;
 *   - scheduling is future-only with a one-minute buffer, mirroring the
 *     server's rule before the user's click ever reaches it;
 *   - status badges and connection banners state only what actually
 *     happened - no copy here can imply a post was published;
 *   - date helpers round-trip between the picker's local wall-clock and
 *     the API's UTC ISO strings without drifting.
 *
 * Run on Node's built-in test runner - no framework, no DOM, no network.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  MIN_LEAD_MS,
  TRACKED_STATUSES,
  accountLabel,
  buildCreateBody,
  buildUpdateBody,
  defaultScheduleLocal,
  describeConnectResult,
  describeDeleteFailure,
  describePostAccount,
  formatSchedule,
  fromDateTimeLocal,
  isAccountTokenStale,
  platformLabel,
  selectableAccounts,
  statusMeta,
  summariseStatuses,
  toDateTimeLocal,
  validateScheduleTime,
  type SocialAccount,
  type ScheduledPost,
} from "../src/components/studio/schedulerLogic.ts";

/** Fixed "now" in local time so every assertion is timezone-independent. */
const NOW = new Date(2026, 10, 3, 10, 0, 0, 0);

const ACCOUNT_ID = "22222222-2222-4222-8222-222222222222";
const POST_ID = "11111111-1111-4111-8111-111111111111";

const ACCOUNT: SocialAccount = {
  id: ACCOUNT_ID,
  platform: "facebook",
  account_name: "My Channel",
  created_at: "2026-10-01T00:00:00.000Z",
};

const POST: ScheduledPost = {
  id: POST_ID,
  content: "Hello",
  media_url: null,
  scheduled_at: "2026-11-03T11:30:00.000Z",
  status: "pending",
  social_account_id: ACCOUNT_ID,
};

/* --- datetime-local round trip ------------------------------------------ */

test("toDateTimeLocal formats a local date with zero padding", () => {
  const value = toDateTimeLocal(new Date(2026, 0, 5, 9, 7));

  assert.equal(value, "2026-01-05T09:07");
});

test("toDateTimeLocal returns an empty string for invalid input", () => {
  assert.equal(toDateTimeLocal("not a date"), "");
});

test("fromDateTimeLocal converts picker input into a UTC ISO string", () => {
  const iso = fromDateTimeLocal("2026-11-03T11:30");

  assert.equal(iso, new Date(2026, 10, 3, 11, 30).toISOString());
});

test("fromDateTimeLocal returns null for empty or invalid input", () => {
  assert.equal(fromDateTimeLocal(""), null);
  assert.equal(fromDateTimeLocal("totally-invalid"), null);
});

test("local -> ISO -> local round-trip preserves the wall-clock time", () => {
  const original = "2026-12-24T18:45";
  const roundTripped = toDateTimeLocal(fromDateTimeLocal(original) ?? "invalid");

  assert.equal(roundTripped, original);
});

/* --- default schedule slot ---------------------------------------------- */

test("defaultScheduleLocal rounds up to the next half-hour (+1h)", () => {
  assert.equal(defaultScheduleLocal(new Date(2026, 10, 3, 10, 15)), "2026-11-03T11:30");
  assert.equal(defaultScheduleLocal(new Date(2026, 10, 3, 10, 45)), "2026-11-03T12:00");
  assert.equal(defaultScheduleLocal(new Date(2026, 10, 3, 10, 30)), "2026-11-03T11:30");
});

test("defaultScheduleLocal rolls over midnight", () => {
  // 23:15 + 1h = 00:15, rounded up to the next half-hour = 00:30.
  assert.equal(defaultScheduleLocal(new Date(2026, 10, 3, 23, 15)), "2026-11-04T00:30");
});

test("defaultScheduleLocal is always at least an hour ahead", () => {
  for (const minutes of [0, 7, 15, 29, 30, 45, 59]) {
    const now = new Date(2026, 10, 3, 10, minutes);
    const picked = new Date(defaultScheduleLocal(now));

    assert.ok(
      picked.getTime() - now.getTime() >= 60 * 60 * 1000,
      `slot for :${minutes} is too soon`,
    );
  }
});

/* --- validation ---------------------------------------------------------- */

test("validateScheduleTime rejects empty, unparseable, past and too-soon times", () => {
  assert.equal(validateScheduleTime("", NOW), "Pick a date and time.");
  assert.equal(validateScheduleTime("nonsense", NOW), "That date and time is not valid.");

  const past = toDateTimeLocal(new Date(NOW.getTime() - 60_000));
  assert.equal(validateScheduleTime(past, NOW), "Scheduled time must be in the future.");

  // The picker only stores minutes, so "too soon" needs a now with seconds:
  // 10:00:30 vs the picker value 10:01 leaves a 30-second lead.
  const nowWithSeconds = new Date(2026, 10, 3, 10, 0, 30);
  assert.equal(validateScheduleTime("2026-11-03T10:01", nowWithSeconds), "Schedule at least a minute from now.");

  assert.ok(MIN_LEAD_MS >= 60_000, "buffer matches the documented contract");
});

test("validateScheduleTime accepts a comfortably future time", () => {
  const future = toDateTimeLocal(new Date(NOW.getTime() + 10 * 60_000));

  assert.equal(validateScheduleTime(future, NOW), null);
});

/* --- request bodies ------------------------------------------------------ */

test("buildCreateBody rejects an empty post before anything else", () => {
  const result = buildCreateBody(
    { content: "   ", accountId: ACCOUNT_ID, scheduledAtLocal: "2026-11-03T11:30" },
    NOW,
  );

  assert.deepEqual(result, { ok: false, error: "Write some content for your post." });
});

test("buildCreateBody rejects a missing account", () => {
  const result = buildCreateBody(
    { content: "Hello", accountId: "", scheduledAtLocal: "2026-11-03T11:30" },
    NOW,
  );

  assert.deepEqual(result, { ok: false, error: "Choose an account to post to." });
});

test("buildCreateBody rejects a past scheduling time", () => {
  const past = toDateTimeLocal(new Date(NOW.getTime() - 5 * 60_000));
  const result = buildCreateBody(
    { content: "Hello", accountId: ACCOUNT_ID, scheduledAtLocal: past },
    NOW,
  );

  assert.deepEqual(result, { ok: false, error: "Scheduled time must be in the future." });
});

test("buildCreateBody produces exactly the POST body the API documents", () => {
  const result = buildCreateBody(
    { content: "  Hello world  ", accountId: ACCOUNT_ID, scheduledAtLocal: "2026-11-03T11:30" },
    NOW,
  );

  assert.deepEqual(result, {
    ok: true,
    body: {
      content: "Hello world",
      scheduled_at: new Date(2026, 10, 3, 11, 30).toISOString(),
      social_account_id: ACCOUNT_ID,
    },
  });

  if (result.ok) {
    assert.deepEqual(
      Object.keys(result.body).sort(),
      ["content", "scheduled_at", "social_account_id"],
      "no extra fields (media is deliberately absent)",
    );
  }
});

test("buildUpdateBody sends only content and scheduled_at", () => {
  const result = buildUpdateBody(
    { content: "  Edited  ", scheduledAtLocal: "2026-11-04T09:00" },
    NOW,
  );

  assert.deepEqual(result, {
    ok: true,
    body: {
      content: "Edited",
      scheduled_at: new Date(2026, 10, 4, 9, 0).toISOString(),
    },
  });

  if (result.ok) {
    assert.deepEqual(Object.keys(result.body).sort(), ["content", "scheduled_at"]);
  }
});

test("buildUpdateBody rejects empty content and invalid times", () => {
  assert.deepEqual(
    buildUpdateBody({ content: "", scheduledAtLocal: "2026-11-04T09:00" }, NOW),
    { ok: false, error: "Write some content for your post." },
  );

  assert.deepEqual(buildUpdateBody({ content: "Hi", scheduledAtLocal: "junk" }, NOW), {
    ok: false,
    error: "That date and time is not valid.",
  });
});

/* --- status badges ------------------------------------------------------- */

test("statusMeta covers every status the scheduler writes", () => {
  for (const status of [...TRACKED_STATUSES, "skipped"] as const) {
    const meta = statusMeta(status);

    assert.ok(meta.label.length > 0, `label for ${status}`);
    assert.ok(meta.className.includes("border-"), `classes for ${status}`);
  }

  assert.equal(statusMeta("published").label, "Published");
  assert.equal(statusMeta("failed").label, "Failed");
});

test("statusMeta falls back to the raw value for unknown statuses", () => {
  const meta = statusMeta("something-new");

  assert.equal(meta.label, "something-new");
  assert.ok(meta.className.includes("border-"));
});

test("summariseStatuses counts tracked statuses and ignores others", () => {
  const counts = summariseStatuses([
    POST,
    { ...POST, id: "a", status: "pending" },
    { ...POST, id: "b", status: "published" },
    { ...POST, id: "c", status: "failed" },
    { ...POST, id: "d", status: "weird" },
  ]);

  assert.deepEqual(counts, { pending: 2, publishing: 0, published: 1, failed: 1 });
});

/* --- display helpers ----------------------------------------------------- */

test("formatSchedule renders a real timestamp and a placeholder for junk", () => {
  const rendered = formatSchedule("2026-06-15T12:00:00.000Z");

  assert.ok(rendered.includes("2026"), `got: ${rendered}`);
  assert.ok(!rendered.includes("Invalid"), `got: ${rendered}`);
  assert.equal(formatSchedule("not-a-date"), "Unknown date");
});

test("platformLabel knows Facebook and capitalises the rest", () => {
  assert.equal(platformLabel("facebook"), "Facebook");
  assert.equal(platformLabel("instagram"), "Instagram");
  assert.equal(platformLabel("othernet"), "Othernet");
  assert.equal(platformLabel(""), "Unknown platform");
});

test("accountLabel prefers the real name and falls back honestly", () => {
  assert.equal(accountLabel(ACCOUNT), "My Channel");
  assert.equal(accountLabel({ ...ACCOUNT, account_name: "  " }), "Facebook account");
  assert.equal(accountLabel({ ...ACCOUNT, account_name: null }), "Facebook account");
});

test("describePostAccount reports linked, missing and unlinked targets", () => {
  assert.equal(describePostAccount(POST, [ACCOUNT]), "My Channel");
  assert.equal(describePostAccount(POST, []), "Unknown account");
  assert.equal(describePostAccount({ ...POST, social_account_id: null }, [ACCOUNT]), "No account linked");
});

/* --- Task 36: token staleness for the reconnect affordance ---------------- */

test("isAccountTokenStale: missing, undated and past expiries are flagged", () => {
  assert.equal(isAccountTokenStale({ ...ACCOUNT, token_expires_at: null }), true);
  assert.equal(isAccountTokenStale({ ...ACCOUNT, token_expires_at: undefined }), true);
  assert.equal(isAccountTokenStale({ ...ACCOUNT, token_expires_at: "not a date" }), true);
  assert.equal(
    isAccountTokenStale({ ...ACCOUNT, token_expires_at: "2020-10-01T00:00:00.000Z" }),
    true,
  );
});

test("isAccountTokenStale: a future expiry is NOT flagged", () => {
  assert.equal(
    isAccountTokenStale({ ...ACCOUNT, token_expires_at: "2099-01-01T00:00:00.000Z" }),
    false,
  );
});

/* --- OAuth return banners ------------------------------------------------ */

test("describeConnectResult reports a successful connection with the count", () => {
  const two = describeConnectResult(new URLSearchParams("fb=connected&n=2"));

  assert.deepEqual(two, { kind: "success", message: "Facebook connected - 2 Pages saved." });

  const one = describeConnectResult(new URLSearchParams("fb=connected&n=1"));

  assert.equal(one?.message, "Facebook connected - 1 Page saved.");
});

test("describeConnectResult maps every documented error code", () => {
  const codes = ["auth-required", "auth-mismatch", "pages-unavailable", "no-pages", "save-failed"];

  for (const code of codes) {
    const banner = describeConnectResult(new URLSearchParams(`fb_error=${code}`));

    assert.equal(banner?.kind, "error", code);
    assert.ok((banner?.message.length ?? 0) > 20, `message for ${code}`);
  }
});

test("describeConnectResult gives actionable guidance for session-bound refusals", () => {
  // The callback stops before any database write for both codes, so each
  // message must say what to do next and - for a refusal - that nothing
  // was connected, without hinting at whose session it belonged to.
  const required = describeConnectResult(new URLSearchParams("fb_error=auth-required"));
  assert.equal(required?.kind, "error");
  assert.match(required!.message, /sign in/i);
  assert.match(required!.message, /connect Facebook again/i);

  const mismatch = describeConnectResult(new URLSearchParams("fb_error=auth-mismatch"));
  assert.equal(mismatch?.kind, "error");
  assert.match(mismatch!.message, /nothing was connected/i);
  assert.match(mismatch!.message, /try connecting Facebook again/i);
  // Honest and non-leaking: no claim that another user is signed in.
  assert.ok(!mismatch!.message.includes("another user"), mismatch!.message);
});

test("describeConnectResult stays honest for unknown codes and empty params", () => {
  const unknown = describeConnectResult(new URLSearchParams("fb_error=brand-new-code"));

  assert.equal(unknown?.kind, "error");
  assert.equal(unknown?.message, "Facebook connection did not complete. Please try again.");

  assert.equal(describeConnectResult(new URLSearchParams("")), null);
  assert.equal(describeConnectResult(new URLSearchParams("utm_source=x")), null);
});

test("pg=partial states that the Page discovery stopped early (Task 30R/D1)", () => {
  const partial = describeConnectResult(
    new URLSearchParams("fb=connected&n=3&pg=partial"),
  );

  assert.equal(partial?.kind, "success", "Pages WERE saved — this is not an error");
  assert.match(partial!.message, /^Facebook connected - 3 Pages saved\./);
  assert.match(
    partial!.message,
    /some Pages may be missing/,
    "an incomplete listing must never be implied as complete",
  );
  assert.match(partial!.message, /connect Facebook again to retry/);
  assert.ok(!partial!.message.includes("0 Pages"), partial!.message);

  // Without the flag the message stays byte-identical to the pre-D1 text.
  const complete = describeConnectResult(new URLSearchParams("fb=connected&n=3"));
  assert.equal(complete?.message, "Facebook connected - 3 Pages saved.");
  assert.ok(!complete!.message.includes("missing"), complete!.message);

  // It composes with the Instagram suffix rather than replacing it.
  const both = describeConnectResult(
    new URLSearchParams("fb=connected&n=1&pg=partial&ig=none"),
  );
  assert.match(both!.message, /some Pages may be missing/);
  assert.match(both!.message, /No linked Instagram professional account was found/);
});

/* --- delete failures ------------------------------------------------------ */

test("describeDeleteFailure explains the foreign-key refusal, passes others through", () => {
  const explained = describeDeleteFailure("Failed to delete post");

  assert.ok(explained.includes("publishing logs"), explained);
  assert.notEqual(explained, "Failed to delete post");

  assert.equal(describeDeleteFailure("Failed to fetch"), "Failed to fetch");
});

/* --- Instagram connect flags ---------------------------------------------- */

test("describeConnectResult explains each Instagram outcome honestly", () => {
  const connected = describeConnectResult(
    new URLSearchParams("fb=connected&n=1&ig=connected"),
  );

  assert.equal(connected?.kind, "success");
  assert.ok(connected?.message.includes("Facebook connected - 1 Page saved."));
  assert.ok(connected?.message.includes("Instagram professional account was also saved"));
  assert.ok(connected?.message.includes("connection only"));
  assert.ok(connected?.message.includes("not available yet"), "must state posting is not live");

  const none = describeConnectResult(new URLSearchParams("fb=connected&n=1&ig=none"));

  assert.equal(none?.kind, "success");
  assert.ok(none?.message.includes("No linked Instagram professional account"));
  assert.ok(none?.message.includes("Business or Creator"));

  const error = describeConnectResult(new URLSearchParams("fb=connected&n=2&ig=error"));

  assert.equal(error?.kind, "error");
  assert.ok(error?.message.includes("Facebook connected - 2 Pages saved."));
  assert.ok(error?.message.includes("Instagram discovery failed"));
  assert.ok(error?.message.includes("Facebook Pages are saved"));
});

test("describeConnectResult keeps the original banner when no Instagram flag rides along", () => {
  const plain = describeConnectResult(new URLSearchParams("fb=connected&n=3"));

  assert.deepEqual(plain, {
    kind: "success",
    message: "Facebook connected - 3 Pages saved.",
  });

  // An unknown Instagram flag invents nothing.
  const unknownIg = describeConnectResult(new URLSearchParams("fb=connected&n=1&ig=bogus"));

  assert.deepEqual(unknownIg, {
    kind: "success",
    message: "Facebook connected - 1 Page saved.",
  });
});

test("selectableAccounts keeps only Facebook rows in the composer", () => {
  const facebook: SocialAccount = { id: "f-1", platform: "facebook", account_name: "Page" };
  const instagram: SocialAccount = {
    id: "i-1",
    platform: "instagram",
    account_name: "creator.one",
  };
  const youtube: SocialAccount = { id: "y-1", platform: "youtube", account_name: null };

  assert.deepEqual(selectableAccounts([facebook, instagram, youtube]), [facebook]);
  assert.deepEqual(selectableAccounts([instagram, youtube]), []);
  assert.deepEqual(selectableAccounts([]), []);
});
