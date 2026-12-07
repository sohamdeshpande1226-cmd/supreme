/**
 * Tests for Task 46 — Instagram account selection UI.
 *
 * Two halves, like the other suites:
 *   - behavioural: instagramSelectionLogic.ts's pure decision functions
 *     carry the full matrix — every status in every env payload the
 *     backend can produce today;
 *   - wiring: source scans of InstagramAccountPanel.tsx prove it renders
 *     from these modules only, calls exactly the endpoints that exist,
 *     gates selection on the server's own verdict, and never invents an
 *     eligibility or an identity.
 *
 * No browser, no network, no Meta.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  dedicatedVerdict,
  mappingVerdicts,
} from "../src/components/studio/instagramSelectionLogic.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

const read = (relative: string) =>
  readFileSync(path.join(ROOT, relative), "utf8");

const PANEL_PATH = "src/components/studio/InstagramAccountPanel.tsx";
const SCHEDULER_PATH = "src/components/studio/SocialScheduler.tsx";

/* --- behaviour: dedicated connection verdicts ------------------------------- */

test("dedicated: eligible BUSINESS and CREATOR resolve as eligible + professional", () => {
  for (const type of ["BUSINESS", "business", "Creator", "CREATOR"]) {
    const verdict = dedicatedVerdict({
      discovery: { status: "eligible", accountType: type, professional: true },
    });

    assert.equal(verdict.status, "eligible");
    assert.equal(verdict.professional, true, `type ${type}`);
  }
});

test("dedicated: PERSONAL is connected but never professionally eligible", () => {
  const verdict = dedicatedVerdict({
    discovery: { status: "personal", accountType: "PERSONAL", professional: false },
  });

  assert.equal(verdict.status, "personal");
  assert.equal(verdict.professional, false);
  assert.match(verdict.summary, /PERSONAL/i);
  assert.match(verdict.summary, /Business or Creator/i);
});

test("dedicated: expired and unreadable are separate honest states, neither eligible", () => {
  const expired = dedicatedVerdict({ discovery: { status: "expired" } });
  assert.equal(expired.status, "expired");
  assert.equal(expired.professional, false);
  assert.match(expired.summary, /expired/i);

  const missing = dedicatedVerdict({ discovery: { status: "unreadable-token" } });
  assert.equal(missing.status, "unreadable-token");
  assert.equal(missing.professional, false);
  assert.match(missing.summary, /could not be read/i);

  const rejected = dedicatedVerdict({ discovery: { status: "token-rejected" } });
  assert.equal(rejected.status, "token-rejected");
  assert.equal(rejected.professional, false);
});

test("dedicated: not-connected / failed / malformed / missing all fail closed honestly", () => {
  const notConnected = dedicatedVerdict({ discovery: { status: "not-connected" } });
  assert.equal(notConnected.status, "not-connected");
  assert.equal(notConnected.professional, false);

  const failed = dedicatedVerdict({ discovery: { status: "failed" } });
  assert.equal(failed.status, "failed");
  assert.equal(failed.professional, false);

  const missing = dedicatedVerdict({});
  assert.equal(missing.status, "missing");
  assert.equal(missing.professional, false);

  const garbage = dedicatedVerdict({ nonsense: true });
  assert.equal(garbage.status, "missing");
});

test("dedicated: no verdict ever reports an account type that was not provided", () => {
  // A misread or unexpected PAYLOAD must not invent an IG account.
  for (const payload of [
    { discovery: { status: "eligible", professional: true } }, // no type
    { discovery: { status: "eligible", accountType: "ADMIN", professional: true } },
    { discovery: { status: "eligible", accountType: "mobile", professional: true } },
  ]) {
    const verdict = dedicatedVerdict(payload);
    assert.equal(
      verdict.professional,
      false,
      `forged professional verdict for ${JSON.stringify(payload)}`,
    );
  }
});

test("dedicated: type upper-casing still only accepts BUSINESS|CREATOR", () => {
  const business = dedicatedVerdict({
    discovery: { status: "eligible", accountType: " business ", professional: true },
  });
  assert.equal(business.professional, true);

  const notBusiness = dedicatedVerdict({
    discovery: { status: "eligible", accountType: "business2", professional: true },
  });
  assert.equal(notBusiness.professional, false);
});

/* --- behaviour: mapping verdicts (FB Pages → IG) ------------------------- */

const mappingRow = (
  status: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> => ({
  pageAccountId: "p-1",
  pageId: "1001",
  pageName: "Supreme Test Page",
  status,
  ...extra,
});

test("mapping: linked+BUSINESS -> eligible + professional", () => {
  const out = mappingVerdicts({
    mapping: {
      status: "mapped",
      pages: [
        mappingRow("linked", {
          linked: { instagramAccountId: "1784", username: "creator.ig", accountType: "BUSINESS" },
        }),
      ],
    },
  });

  assert.equal(out.pages.length, 1);
  assert.equal(out.pages[0].linked, true);
  assert.equal(out.pages[0].professional, true);
  assert.ok(out.pages[0].label.toLowerCase().includes("business"));
});

test("mapping: linked+CREATOR -> eligible + professional", () => {
  const out = mappingVerdicts({
    mapping: {
      status: "mapped",
      pages: [
        mappingRow("linked", {
          linked: { instagramAccountId: "1784", username: "creator.ig", accountType: "CREATOR" },
        }),
      ],
    },
  });

  assert.equal(out.pages[0].professional, true);
});

test("mapping: linked+PERSONAL -> connected but the row is flagged non-professional", () => {
  const out = mappingVerdicts({
    mapping: {
      status: "mapped",
      pages: [
        mappingRow("linked", {
          linked: { instagramAccountId: "1784", username: "personal.ig", accountType: "PERSONAL" },
        }),
      ],
    },
  });

  assert.equal(out.pages[0].linked, true);
  assert.equal(out.pages[0].professional, false);
  assert.ok(out.pages[0].label.toLowerCase().includes("not"));
});

test("mapping: linked + unknown accountType stays not-professional — never invented", () => {
  const out = mappingVerdicts({
    mapping: {
      status: "mapped",
      pages: [
        mappingRow("linked", {
          linked: { instagramAccountId: "1784", username: "x.ig", accountType: "PRO" },
        }),
      ],
    },
  });

  assert.equal(out.pages[0].professional, false);

  const missing = mappingVerdicts({
    mapping: {
      status: "mapped",
      pages: [
        mappingRow("linked", {
          linked: { instagramAccountId: "1784", username: "x.ig" },
        }),
      ],
    },
  });

  assert.equal(missing.pages[0].professional, false);
});

test("mapping: not-linked and unsupported-type reported accurately and not selectable", () => {
  const out = mappingVerdicts({
    mapping: {
      status: "mapped",
      pages: [
        mappingRow("not-linked"),
        mappingRow("unsupported-type"),
      ],
    },
  });

  assert.equal(out.pages.length, 2);
  assert.equal(out.pages[0].professional, false);
  assert.equal(out.pages[1].professional, false);
  assert.match(out.pages[0].label, /no Instagram account/i);
  assert.match(out.pages[1].label, /not a professional/i);
});

test("mapping: expired / rejected / failed / malformed — each honest, none eligible", () => {
  for (const status of [
    "expired-token",
    "unreadable-token",
    "token-rejected",
    "permission-denied",
    "malformed-response",
    "failed",
  ]) {
    const out = mappingVerdicts({
      mapping: { status: "mapped", pages: [mappingRow(status)] },
    });

    assert.equal(out.pages[0].professional, false, `status ${status}`);
  }
});

test("mapping: no-mapped-pages and malformed envelope degrade to empty, never professional", () => {
  const noPages = mappingVerdicts({ mapping: { status: "no-pages", pages: [] } });
  assert.deepEqual(noPages.pages, []);

  const garbage = mappingVerdicts({ nonsense: true });
  assert.deepEqual(garbage.pages, []);

  const badRow = mappingVerdicts({
    mapping: { status: "mapped", pages: ["not-an-object", 1, null] },
  });
  assert.deepEqual(badRow.pages, []);
});

/*
 * --- wiring pins: the panel is dumb plumbing --------------------------------
 */

test("the panel renders from the backends only — no other hostings, no endpoint invention", () => {
  const src = read(PANEL_PATH);

  assert.ok(src.includes('"/api/instagram/discover"'), "hits the dedicated discovery only");
  assert.ok(src.includes('"/api/instagram/mapping"'), "hits the documented mapping only");
  assert.ok(
    !/fetch\(\s*["'`]https?:/i.test(src),
    "no absolute-origin fetch in the client",
  );
  assert.ok(
    src.includes("dedicatedVerdict") && src.includes("mappingVerdicts"),
    "verdicts are derived, never authored",
  );
});

test("the panel reconnect goes to the existing Instagram OAuth start route", () => {
  const src = read(PANEL_PATH);

  assert.ok(src.includes('href="/api/auth/instagram"'));
  assert.ok(!src.includes("/api/auth/facebook"), "the Instagram flow never silently routes to Facebook");
});

test("toggling eligibility is gated by the server verdict, never by the client", () => {
  const src = read(PANEL_PATH);

  assert.ok(
    src.includes("dedicated.professional") || src.includes("dedicated?.professional"),
    "toggle reads the server verdict",
  );
  assert.ok(
    /disabled=\{!canToggleDedicated\}/.test(src),
    "the share-to-instagram toggle disables when ineligible",
  );
  assert.ok(
    src.includes('dedicated?.status === "not-connected"'),
    "the connect-or-reconnect wording depends solely on connection state",
  );
});

test("the panel represents the empty/error states and offers retry honestly", () => {
  const src = read(PANEL_PATH);

  assert.ok(src.includes('role="alert"'), "error is announced");
  assert.ok(
    src.includes("Please try again below.") || src.includes("Try again"),
    "an actionable retry is offered",
  );
  assert.ok(
    src.includes("No Instagram accounts stored yet"),
    "the empty-state is described plainly",
  );
});

test("the panel mounts alongside the existing connected accounts section — unmodified", () => {
  const scheduler = read(SCHEDULER_PATH);

  assert.ok(
    scheduler.includes('InstagramAccountPanel'),
    "the panel is mounted in SocialScheduler",
  );
  assert.ok(
    scheduler.includes("accounts={accounts}") &&
      scheduler.includes("accountsError={accountsError}"),
    "the panel consumes the already-fetched rows rather than refetching",
  );
  // The FB composer selector remains untouched: Facebook accounts are
  // still the only publish target in this build.
  assert.ok(
    scheduler.includes("publishableAccounts.map("),
    "the Facebook composer select stays FB-filtered",
  );
});

test("no token, secret or sealed value appears in the panel source or JSX", () => {
  const src = read(PANEL_PATH);

  for (const forbidden of [
    "encryptToken",
    "decryptToken",
    "access_token",
    "appsecret",
    "APP_SECRET",
    "TOKEN_ENCRYPTION_KEY",
    "NEXT_PUBLIC_",
  ]) {
    assert.ok(
      !src.includes(forbidden),
      `panel must never reference or render: ${forbidden}`,
    );
  }

  // The panel also must not claim a working IG publish path that does not exist.
  assert.ok(
    !/published to instagram|posted to instagram|will be posted/i.test(src),
    "the panel does not claim publishing works before it does",
  );
});
