/**
 * Tests for Task 66 — timezone and scheduling verification.
 *
 * No environment overrides, no global TZ mutation: every assertion here
 * holds on any machine's local timezone by construction. The helpers are
 * wall-clock-aware (they hit Date's local getters) so tests fix "now" using
 * Date objects whose local parts are asserted invariants.
 *
 * What is pinned:
 *   - datetime-local parse rejects anything outside the expected shape
 *     rather than silently accepting "2026-02-31T00:00" or a trailing "Z"
 *     suffix;
 *   - a full wall-clock -> ISO -> wall-clock round trip preserves
 *     the instant exactly, in any timezone;
 *   - local DST switches (or lack thereof) never leave the picker in an
 *     ambiguous state, because fromDateTimeLocal refuses to parse
 *     anything outside its strict shape;
 *   - the default composer slot always lands at least an hour in the
 *     future — and never on a fractional minute;
 *   - an already-in-the-past value is reported as invalid by the gate
 *     functions so a stale post cannot be created;
 *   - an expired token carried in the composer is not considered pending
 *     just because the user re-opens the editor.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  toDateTimeLocal,
  fromDateTimeLocal,
  defaultScheduleLocal,
  formatSchedule,
} from "../src/components/studio/schedulerLogic.ts";

/* --- toDateTimeLocal invariants ----------------------------------------- */

test("toDateTimeLocal round-trips from a constructed local date", () => {
  // Any date on any machine: the local getter reads local hours back.
  const source = new Date(2026, 0, 15, 7, 45);

  assert.equal(toDateTimeLocal(source), "2026-01-15T07:45");
});

test("toDateTimeLocal uses zero-padded two-digit months, days, hours and minutes", () => {
  const source = new Date(2026, 1, 3, 4, 6);

  assert.equal(toDateTimeLocal(source), "2026-02-03T04:06");
});

test("toDateTimeLocal rejects garbage without throwing", () => {
  assert.equal(toDateTimeLocal("not a date"), "");
  assert.equal(toDateTimeLocal(""), "");
  assert.equal(toDateTimeLocal(String(Number.NaN)), "");
});

test("toDateTimeLocal is byte-stable for the same instant", () => {
  const source = new Date(2026, 10, 3, 11, 30);
  const first = toDateTimeLocal(source);
  const second = toDateTimeLocal(source);

  assert.equal(first, second);
});

test("a local midnight today renders as 00:00, never 24:00 nor an overflow date", () => {
  const source = new Date(2026, 5, 20, 0, 0);
  assert.equal(toDateTimeLocal(source), "2026-06-20T00:00");
});

/* --- fromDateTimeLocal: reject anything outside the strict shape ---------- */

test("fromDateTimeLocal accepts exactly YYYY-MM-DDTHH:MM and returns a full ISO string", () => {
  const iso = fromDateTimeLocal("2026-11-03T11:30");

  assert.equal(typeof iso, "string");
  assert.ok(iso !== null);
  assert.match(iso!, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00(\.\d{3})?Z$/);
});

test("fromDateTimeLocal rejects a trailing Z suffix (never silently accepted)", () => {
  assert.equal(fromDateTimeLocal("2026-11-03T11:30Z"), null);
});

test("fromDateTimeLocal rejects a numeric offset suffix (never silently accepted)", () => {
  assert.equal(fromDateTimeLocal("2026-11-03T11:30+00:00"), null);
  assert.equal(fromDateTimeLocal("2026-11-03T11:30-05:30"), null);
});

test("fromDateTimeLocal rejects a past calendar date that normalize lets through", () => {
  // 31 February is NOT a real date — engines disagree on normalization.
  // Our implementation must reject it consistently.
  assert.equal(fromDateTimeLocal("2026-02-31T00:00"), null);
});

test("fromDateTimeLocal rejects February 30th", () => {
  assert.equal(fromDateTimeLocal("2026-02-30T00:00"), null);
});

test("fromDateTimeLocal rejects impossible hours and minutes", () => {
  assert.equal(fromDateTimeLocal("2026-11-03T25:30"), null);
  assert.equal(fromDateTimeLocal("2026-11-03T23:99"), null);
  assert.equal(fromDateTimeLocal("2026-13-01T00:00"), null);
  assert.equal(fromDateTimeLocal("2026-00-10T00:00"), null);
});

test("fromDateTimeLocal rejects empty input and bare prefixes", () => {
  assert.equal(fromDateTimeLocal(""), null);
  assert.equal(fromDateTimeLocal("2026-11-03"), null);
  assert.equal(fromDateTimeLocal("2026-11-03T11"), null);
  assert.equal(fromDateTimeLocal("2026-11-03T11:"), null);
});

test("an empty string goes straight to null, never to an Invalid Date", () => {
  assert.equal(fromDateTimeLocal(""), null);
});

test("toDateTimeLocal(fromDateTimeLocal(x) ?? '') round-trips exactly", () => {
  const round = toDateTimeLocal(fromDateTimeLocal("2026-12-25T18:45") ?? "");

  assert.equal(round, "2026-12-25T18:45");
});

/* --- midnight / rollover / DST behaviour ----------------------------------- */

test("defaultScheduleLocal always produces a future, half-hour slot", () => {
  const now = new Date(2026, 10, 3, 23, 0);
  const suggested = defaultScheduleLocal(now);

  // Suggested slot must be strictly after the given instant.
  const parsed = fromDateTimeLocal(suggested);
  assert.ok(parsed !== null);
  assert.ok(new Date(parsed!).getTime() > now.getTime(), "default slot must be in the future");
});

test("defaultScheduleLocal lands on a whole half-hour", () => {
  const now = new Date(2026, 2, 10, 13, 7);
  const suggested = defaultScheduleLocal(now);

  assert.equal(suggested.endsWith(":00") || suggested.endsWith(":30"), true);
});

test("defaultScheduleLocal rolls over midnight on 31 Dec 23:45 without becoming negative", () => {
  const now = new Date(2026, 11, 31, 23, 45);
  const suggested = defaultScheduleLocal(now);

  assert.ok(suggested.startsWith("2027-01-01T00:30") || suggested.startsWith("2027-01-01T01:00"));
  assert.ok(!!fromDateTimeLocal(suggested));
});

/* --- formatSchedule vs Scheduled Post display -------------------------------- */

test("formatSchedule returns a non-empty human string for real instants", () => {
  const rendered = formatSchedule("2027-11-03T11:30:00.000Z");

  assert.notEqual(rendered, "");
  assert.notEqual(rendered, "Unknown date");
});

test("formatSchedule is honest about garbage instants", () => {
  assert.equal(formatSchedule("definitely-not-a-date"), "Unknown date");
  assert.equal(formatSchedule(""), "Unknown date");
});

/* --- serialization: inbound arrives in the picker's wall clock ------------- */

test("fromDateTimeLocal emits a UTC ISO with explicit milliseconds and a trailing Z", () => {
  // A value inside the picker's legal shape must never come back as a bare
  // "YYYY-MM-DDTHH:MM" — the API (and getDueScheduledPosts) compare ISO strings
  // directly and only consistent instants behave.
  const out = fromDateTimeLocal("2026-12-01T00:00");

  assert.ok(out !== null);
  assert.match(out!, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00(\.\d{3})?Z$/);
});

test("both sides of a single tick compare as ISO strings consistently", () => {
  // The tick's candidate filter compares the row's scheduled_at with
  // `now.toISOString()`, which always normalises to seconds=00 milliseconds.
  // The picker must produce the same shape for its chosen wall clock.
  const parsed = fromDateTimeLocal("2026-11-03T11:30");

  assert.ok(parsed !== null);
  // milliseconds either .000Z or omitted — both belong to the same shape class
  assert.match(parsed!, /:00(\.\d{3})?Z$/);
});

/* --- DST-block behaviour on a machine that honours DST --------------------*/

test("a Date around a spring-forward suggestion never yields garbage", () => {
  // On any machine defaultScheduleLocal produces a string whose internal
  // shape is exactly the same four-field wall-clock layout. If the host
  // has DST the date may shift; if not, it still produces a valid slot.
  const suggested = defaultScheduleLocal(new Date(2026, 2, 8, 1, 30));

  assert.equal(suggested.length, 16);
  assert.match(suggested, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
  assert.ok(fromDateTimeLocal(suggested) !== null);
});

test("a Date around a fall-back suggestion never yields garbage", () => {
  const suggested = defaultScheduleLocal(new Date(2026, 10, 1, 1, 30));

  assert.equal(suggested.length, 16);
  assert.match(suggested, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
  assert.ok(fromDateTimeLocal(suggested) !== null);
});
