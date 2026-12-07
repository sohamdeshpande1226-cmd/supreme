/**
 * Abuse protection for the chat endpoint: origin checking and rate limiting.
 *
 * This module is deliberately free of Next.js imports and of any dependency.
 * That keeps the rules easy to reason about and easy to unit test (see
 * /tests/request-guard.test.ts), and it means nothing here can reach the
 * browser by accident.
 *
 * ---------------------------------------------------------------------------
 * LIMITATION: in-memory rate limiting does not survive a serverless deploy.
 *
 * A serverless platform runs many short-lived instances behind a load
 * balancer. Each instance keeps its OWN copy of these counters, so:
 *
 *   - the real limit is (configured limit) x (number of warm instances).
 *     Ten warm instances means ten times the traffic you configured.
 *   - counters reset whenever an instance is recycled or cold-starts.
 *   - nothing is shared, so a single attacker can be spread across instances.
 *
 * The global ceiling below is a per-instance FLOOR, not a true global cap.
 * For a real launch, back this with either a shared store (Redis / Vercel
 * KV / Upstash) or platform-level rate limiting (e.g. Vercel firewall rules),
 * and keep this file as the cheap first layer.
 * ---------------------------------------------------------------------------
 */

/** Anything the client sends is untrusted input, never proof of identity. */
export interface GuardConfig {
  /** Requests allowed per client per window. */
  perClientPerMinute: number;
  /** Ceiling shared by every client in this process per window. */
  globalPerMinute: number;
  /**
   * Exact origins allowed to call the API, or null when the operator has not
   * configured any. Null means "fall back to same-origin / development rules".
   */
  allowedOrigins: string[] | null;
  isDevelopment: boolean;
}

export interface OriginDecision {
  allowed: boolean;
  reason: string;
}

export interface RateLimitDecision {
  allowed: boolean;
  limit: number;
  remaining: number;
  /** Epoch milliseconds when the current window ends. */
  resetAt: number;
  /** Which limit was hit, so the log tells us what happened. */
  scope: "client" | "global";
}

export const DEFAULT_WINDOW_MS = 60_000;

/** Loopback hosts allowed in development, on any port. */
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1", "0.0.0.0"]);

function hostOf(origin: string): string | null {
  try {
    return new URL(origin).host.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * Decides whether a request may proceed.
 *
 * Policy, in order:
 *  1. No Origin header at all -> allowed. Browsers always send Origin on a
 *     cross-site POST, so a missing one means a non-browser client (curl,
 *     health check, server-to-server). That is not a CSRF vector, and the rate
 *     limiter still applies.
 *  2. ALLOWED_ORIGINS configured -> exact match only. This is the strict mode
 *     to use in production.
 *  3. Development -> any loopback host on any port.
 *  4. Production without configuration -> same-origin only, comparing against
 *     the request Host. This blocks cross-site abuse while still letting the
 *     real app work if someone forgets to set ALLOWED_ORIGINS.
 */
export function evaluateOrigin(input: {
  origin: string | null;
  host: string | null;
  config: GuardConfig;
}): OriginDecision {
  const { origin, host, config } = input;

  if (!origin) {
    return { allowed: true, reason: "no-origin-header" };
  }

  const originHost = hostOf(origin);

  if (!originHost) {
    return { allowed: false, reason: "unparseable-origin" };
  }

  if (config.allowedOrigins && config.allowedOrigins.length > 0) {
    const allowed = config.allowedOrigins.some((candidate) => {
      const candidateHost = hostOf(candidate);
      return candidateHost !== null && candidateHost === originHost;
    });

    return allowed
      ? { allowed: true, reason: "allowlist" }
      : { allowed: false, reason: "origin-not-allowlisted" };
  }

  if (config.isDevelopment) {
    const hostname = originHost.replace(/:\d+$/, "");
    return LOOPBACK_HOSTS.has(hostname)
      ? { allowed: true, reason: "development-loopback" }
      : { allowed: false, reason: "origin-not-loopback" };
  }

  // Production fallback: the caller must be on the same origin it is posting to.
  if (!host) {
    return { allowed: false, reason: "no-host-header" };
  }

  const requestHost = host.trim().toLowerCase();

  return requestHost === originHost
    ? { allowed: true, reason: "same-origin" }
    : { allowed: false, reason: "cross-origin" };
}

/**
 * Works out a bucket key for a request.
 *
 * SECURITY: the key is a rate-limiting hint, never an identity. It is not
 * used to grant access to anything.
 *
 * A client can send its own `X-Forwarded-For`, so the LEFTMOST value is
 * attacker-controlled. A trusted reverse proxy APPENDS the real address, so
 * the RIGHTMOST entry is the one to use. Anything unparseable collapses into a
 * single shared bucket rather than minting a fresh quota, which stops an
 * attacker from inventing IPs to multiply their allowance.
 */
export function getClientKey(headers: {
  get(name: string): string | null;
}): string {
  const direct = headers.get("x-real-ip");

  if (direct && direct.trim()) {
    return `ip:${normaliseIp(direct.trim())}`;
  }

  const forwarded = headers.get("x-forwarded-for");

  if (forwarded && forwarded.trim()) {
    const chain = forwarded.split(",").map((part) => part.trim()).filter(Boolean);

    if (chain.length > 0) {
      return `ip:${normaliseIp(chain[chain.length - 1])}`;
    }
  }

  // Real-IP headers some platforms inject ahead of the generic ones.
  for (const name of ["cf-connecting-ip", "x-vercel-forwarded-for", "fly-client-ip"]) {
    const value = headers.get(name);
    if (value && value.trim()) {
      return `ip:${normaliseIp(value.trim().split(",")[0]!.trim())}`;
    }
  }

  // No usable address: share one bucket instead of granting a fresh quota.
  return "ip:unknown";
}

/** Strips an IPv4-mapped IPv6 prefix so the same client maps to one bucket. */
function normaliseIp(value: string): string {
  return value.toLowerCase().replace(/^\[|\]$/g, "").replace(/^::ffff:/, "") || "unknown";
}

interface Bucket {
  count: number;
  windowStart: number;
}

/**
 * Fixed-window limiter with a per-client limit and a process-wide ceiling.
 *
 * `now` and `windowMs` are injectable so tests are deterministic instead of
 * sleeping.
 */
export function createRateLimiter(options: {
  perClient: number;
  global: number;
  windowMs?: number;
  now?: () => number;
}) {
  const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
  const now = options.now ?? Date.now;
  const perClient = Math.max(1, options.perClient);
  const globalLimit = Math.max(1, options.global);

  const clients = new Map<string, Bucket>();
  let globalBucket: Bucket = { count: 0, windowStart: now() };
  let operationsSinceSweep = 0;

  function freshWindow(bucket: Bucket): Bucket {
    if (now() - bucket.windowStart >= windowMs) {
      return { count: 0, windowStart: now() };
    }
    return bucket;
  }

  /**
   * Keeps memory bounded. Without this an attacker could grow the map with one
   * junk key per request, which is a denial of service in its own right.
   */
  function sweep() {
    const cutoff = now() - windowMs;
    for (const [key, bucket] of clients) {
      if (bucket.windowStart < cutoff) clients.delete(key);
    }
    if (globalBucket.windowStart < cutoff) {
      globalBucket = { count: 0, windowStart: now() };
    }
  }

  function check(key: string): RateLimitDecision {
    if (++operationsSinceSweep >= 500) {
      operationsSinceSweep = 0;
      sweep();
    }

    const globalCurrent = freshWindow(globalBucket);

    // Ceiling first: this bounds spend even if the client key is wrong or
    // deliberately spoofed.
    if (globalCurrent.count >= globalLimit) {
      globalBucket = globalCurrent;
      return {
        allowed: false,
        limit: globalLimit,
        remaining: 0,
        resetAt: globalCurrent.windowStart + windowMs,
        scope: "global",
      };
    }

    const existing = clients.get(key);
    const bucket = existing ? freshWindow(existing) : { count: 0, windowStart: now() };

    if (bucket.count >= perClient) {
      clients.set(key, bucket);
      return {
        allowed: false,
        limit: perClient,
        remaining: 0,
        resetAt: bucket.windowStart + windowMs,
        scope: "client",
      };
    }

    bucket.count += 1;
    clients.set(key, bucket);

    globalCurrent.count += 1;
    globalBucket = globalCurrent;

    return {
      allowed: true,
      limit: perClient,
      remaining: perClient - bucket.count,
      resetAt: bucket.windowStart + windowMs,
      scope: "client",
    };
  }

  function reset() {
    clients.clear();
    globalBucket = { count: 0, windowStart: now() };
    operationsSinceSweep = 0;
  }

  return { check, reset, size: () => clients.size };
}

/**
 * The standard 429 header set for a rate-limit decision: X-RateLimit-*
 * plus Retry-After, so clients, browsers and proxies know when retrying
 * can succeed. Shared by every route that answers 429 from a
 * createRateLimiter decision (the OAuth routes carry their own builder
 * for historical reasons; chat keeps a local copy of the same shape).
 *
 * `nowMs` is injectable so tests can pin the Retry-After maths instead
 * of sleeping.
 */
export function rateLimitHeaders(
  decision: { limit: number; remaining: number; resetAt: number },
  nowMs: number = Date.now(),
): Record<string, string> {
  const retryAfterSeconds = Math.max(1, Math.ceil((decision.resetAt - nowMs) / 1000));

  return {
    "X-RateLimit-Limit": String(decision.limit),
    "X-RateLimit-Remaining": String(Math.max(0, decision.remaining)),
    "X-RateLimit-Reset": String(Math.ceil(decision.resetAt / 1000)),
    "Retry-After": String(retryAfterSeconds),
  };
}

/** Reads configuration from the environment, with safe defaults. */
export function loadGuardConfig(env: Record<string, string | undefined>): GuardConfig {
  const parseLimit = (raw: string | undefined, fallback: number): number => {
    const value = Number.parseInt(raw ?? "", 10);
    return Number.isFinite(value) && value > 0 ? value : fallback;
  };

  const configured = (env.ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);

  return {
    perClientPerMinute: parseLimit(env.RATE_LIMIT_PER_MINUTE, 30),
    globalPerMinute: parseLimit(env.RATE_LIMIT_GLOBAL_PER_MINUTE, 300),
    allowedOrigins: configured.length > 0 ? configured : null,
    isDevelopment: env.NODE_ENV !== "production",
  };
}