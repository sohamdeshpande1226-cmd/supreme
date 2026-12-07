/**
 * Tests for the /api/chat abuse protections.
 *
 * Runs on Node's built-in test runner with Node's native TypeScript support,
 * so there is NO test framework to install.
 *
 *   npm test
 *
 * These cover the decision logic only. They never call an AI provider, so they are
 * fast, free, and safe to run as often as you like.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  createRateLimiter,
  evaluateOrigin,
  getClientKey,
  loadGuardConfig,
  type GuardConfig,
} from "../src/lib/server/requestGuard.ts";

/** Builds a Headers-like object from a plain record. */
function headersOf(record: Record<string, string>): { get(name: string): string | null } {
  const map = new Map(
    Object.entries(record).map(([key, value]) => [key.toLowerCase(), value]),
  );
  return { get: (name: string) => map.get(name.toLowerCase()) ?? null };
}

function config(overrides: Partial<GuardConfig> = {}): GuardConfig {
  return {
    perClientPerMinute: 30,
    globalPerMinute: 300,
    allowedOrigins: null,
    isDevelopment: true,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Origin validation
// ---------------------------------------------------------------------------

test("origin: a request with no Origin header is allowed", () => {
  const decision = evaluateOrigin({ origin: null, host: "example.com", config: config() });

  assert.equal(decision.allowed, true, "non-browser clients must still work");
});

test("origin: malformed Origin header is rejected", () => {
  const decision = evaluateOrigin({
    origin: "not-a-valid-origin",
    host: "example.com",
    config: config(),
  });

  assert.equal(decision.allowed, false);
  assert.equal(decision.reason, "unparseable-origin");
});

test("origin: development allows any loopback port", () => {
  for (const origin of [
    "http://localhost:3000",
    "http://localhost:3001",
    "http://127.0.0.1:5173",
  ]) {
    const decision = evaluateOrigin({ origin, host: "localhost:3000", config: config() });

    assert.equal(decision.allowed, true, `${origin} should be allowed in development`);
  }
});

test("origin: development blocks a public host", () => {
  const decision = evaluateOrigin({
    origin: "https://evil.example",
    host: "localhost:3000",
    config: config(),
  });

  assert.equal(decision.allowed, false, "a public site must not reach the dev API");
  assert.equal(decision.reason, "origin-not-loopback");
});

test("origin: production without ALLOWED_ORIGINS falls back to same-origin", () => {
  const prod = config({ isDevelopment: false });

  const same = evaluateOrigin({
    origin: "https://supreme.example",
    host: "supreme.example",
    config: prod,
  });
  assert.equal(same.allowed, true, "the real app must still work");

  const cross = evaluateOrigin({
    origin: "https://evil.example",
    host: "supreme.example",
    config: prod,
  });
  assert.equal(cross.allowed, false, "cross-site must be blocked");
  assert.equal(cross.reason, "cross-origin");
});

test("origin: production blocks when the request has no Host header", () => {
  const decision = evaluateOrigin({
    origin: "https://supreme.example",
    host: null,
    config: config({ isDevelopment: false }),
  });

  assert.equal(decision.allowed, false);
  assert.equal(decision.reason, "no-host-header");
});

test("origin: ALLOWED_ORIGINS is an exact allowlist and wins over everything", () => {
  const strict = config({
    isDevelopment: false,
    allowedOrigins: ["https://supreme.example"],
  });

  assert.equal(
    evaluateOrigin({ origin: "https://supreme.example", host: "evil.example", config: strict })
      .allowed,
    true,
  );

  // Even a different Host must not matter once an allowlist exists.
  assert.equal(
    evaluateOrigin({ origin: "https://evil.example", host: "evil.example", config: strict })
      .allowed,
    false,
  );

  // Port matters: a different port is a different origin.
  assert.equal(
    evaluateOrigin({
      origin: "https://supreme.example:8443",
      host: "supreme.example",
      config: strict,
    }).allowed,
    false,
  );
});

test("origin: comparison ignores case", () => {
  const decision = evaluateOrigin({
    origin: "https://Supreme.Example",
    host: "supreme.example",
    config: config({ isDevelopment: false }),
  });

  assert.equal(decision.allowed, true);
});

// ---------------------------------------------------------------------------
// Client key (identity must not be client-controlled)
// ---------------------------------------------------------------------------

test("client key: uses the RIGHTMOST forwarded address, not the spoofable one", () => {
  const key = getClientKey(
    headersOf({ "x-forwarded-for": "1.1.1.1, 2.2.2.2, 203.0.113.9" }),
  );

  assert.equal(key, "ip:203.0.113.9", "the proxy-appended address must win");
});

test("client key: a client prepending a fake address cannot change its bucket", () => {
  const spoofed = getClientKey(
    headersOf({ "x-forwarded-for": "10.0.0.1,10.0.0.2,10.0.0.3, 198.51.100.7" }),
  );
  const honest = getClientKey(headersOf({ "x-forwarded-for": "198.51.100.7" }));

  assert.equal(spoofed, honest, "spoofing extra hops must not create a new quota");
});

test("client key: missing headers collapse into one shared bucket", () => {
  const a = getClientKey(headersOf({}));
  const b = getClientKey(headersOf({ "user-agent": "something" }));

  assert.equal(a, b);
  assert.equal(a, "ip:unknown");
});

test("client key: prefers x-real-ip and normalises IPv4-mapped IPv6", () => {
  assert.equal(
    getClientKey(headersOf({ "x-real-ip": "203.0.113.9" })),
    "ip:203.0.113.9",
  );
  assert.equal(
    getClientKey(headersOf({ "x-forwarded-for": "::ffff:203.0.113.9" })),
    "ip:203.0.113.9",
  );
});

test("client key: falls back to platform headers", () => {
  assert.equal(
    getClientKey(headersOf({ "cf-connecting-ip": "198.51.100.5" })),
    "ip:198.51.100.5",
  );
});

// ---------------------------------------------------------------------------
// Rate limiting
// ---------------------------------------------------------------------------

test("rate limit: allows requests up to the limit, then blocks with 429 info", () => {
  const limiter = createRateLimiter({ perClient: 3, global: 100, now: () => 0 });

  for (let i = 0; i < 3; i += 1) {
    const decision = limiter.check("ip:a");
    assert.equal(decision.allowed, true, `request ${i + 1} should pass`);
  }

  const blocked = limiter.check("ip:a");

  assert.equal(blocked.allowed, false);
  assert.equal(blocked.scope, "client");
  assert.equal(blocked.remaining, 0);
  assert.equal(blocked.limit, 3);
});

test("rate limit: remaining counts down", () => {
  const limiter = createRateLimiter({ perClient: 2, global: 100, now: () => 0 });

  assert.equal(limiter.check("ip:a").remaining, 1);
  assert.equal(limiter.check("ip:a").remaining, 0);
});

test("rate limit: buckets are independent per client", () => {
  const limiter = createRateLimiter({ perClient: 1, global: 100, now: () => 0 });

  assert.equal(limiter.check("ip:a").allowed, true);
  assert.equal(limiter.check("ip:b").allowed, true, "one client must not starve another");
  assert.equal(limiter.check("ip:a").allowed, false);
});

test("rate limit: spoofing new addresses cannot beat the global ceiling", () => {
  const limiter = createRateLimiter({ perClient: 5, global: 10, now: () => 0 });

  let allowed = 0;
  let blockedByGlobal = 0;

  // An attacker rotating fake IPs would pass the per-client check every time.
  for (let i = 0; i < 40; i += 1) {
    const decision = limiter.check(`ip:fake-${i}`);

    if (decision.allowed) allowed += 1;
    else if (decision.scope === "global") blockedByGlobal += 1;
  }

  assert.equal(allowed, 10, "global ceiling must cap the total");
  assert.equal(blockedByGlobal, 30);
});

test("rate limit: the window resets after it expires", () => {
  let clock = 0;
  const limiter = createRateLimiter({
    perClient: 1,
    global: 100,
    windowMs: 1000,
    now: () => clock,
  });

  assert.equal(limiter.check("ip:a").allowed, true);
  assert.equal(limiter.check("ip:a").allowed, false);

  clock = 1001;

  assert.equal(limiter.check("ip:a").allowed, true, "a new window must allow again");
});

test("rate limit: resetAt points at the end of the current window", () => {
  const limiter = createRateLimiter({
    perClient: 1,
    global: 100,
    windowMs: 60_000,
    now: () => 5_000,
  });

  assert.equal(limiter.check("ip:a").resetAt, 65_000);
});

test("rate limit: memory is swept so junk keys cannot grow forever", () => {
  let clock = 0;
  const limiter = createRateLimiter({
    perClient: 5,
    global: 100_000,
    windowMs: 1000,
    now: () => clock,
  });

  for (let i = 0; i < 1200; i += 1) limiter.check(`ip:junk-${i}`);
  assert.ok(limiter.size() > 0, "entries exist inside the window");

  clock = 60_000;

  // Sweep runs automatically after 500 operations.
  for (let i = 0; i < 600; i += 1) limiter.check(`ip:after-${i}`);

  assert.ok(limiter.size() < 700, "expired entries must be reclaimed");
});

test("rate limit: never blocks when configured limits are nonsense", () => {
  const limiter = createRateLimiter({ perClient: 0, global: -5, now: () => 0 });

  assert.equal(limiter.check("ip:a").allowed, true);
});

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

test("config: reads limits and origins from the environment", () => {
  const loaded = loadGuardConfig({
    RATE_LIMIT_PER_MINUTE: "12",
    RATE_LIMIT_GLOBAL_PER_MINUTE: "99",
    ALLOWED_ORIGINS: "https://a.example, https://b.example",
    NODE_ENV: "production",
  });

  assert.equal(loaded.perClientPerMinute, 12);
  assert.equal(loaded.globalPerMinute, 99);
  assert.deepEqual(loaded.allowedOrigins, ["https://a.example", "https://b.example"]);
  assert.equal(loaded.isDevelopment, false);
});

test("config: falls back to safe defaults for bad values", () => {
  const loaded = loadGuardConfig({
    RATE_LIMIT_PER_MINUTE: "abc",
    RATE_LIMIT_GLOBAL_PER_MINUTE: "-1",
    NODE_ENV: "production",
  });

  assert.equal(loaded.perClientPerMinute, 30);
  assert.equal(loaded.globalPerMinute, 300);
  assert.equal(loaded.allowedOrigins, null, "no ALLOWED_ORIGINS means same-origin fallback");
});