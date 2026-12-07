/**
 * Better Auth runtime wiring (Task 20 — initial setup).
 *
 * Initialization is deliberately LAZY (getAuth(), called from the route
 * handler on first request):
 *
 *   - `next build` evaluates route modules with NODE_ENV=production, and
 *     better-auth throws during initialization when only its built-in default
 *     secret is present. Building must succeed without BETTER_AUTH_SECRET
 *     being set (we may not touch .env.local), so the build must never run
 *     betterAuth().
 *   - The Neon pool is constructed here but NEVER connects eagerly: pool
 *     connections open on the first query, and no query can happen while
 *     login providers are disabled and validateSchema is false.
 *
 * The database option passes neon's Pool straight to better-auth, which
 * wraps it in a Kysely PostgresDialect (it duck-types any object with
 * `connect()` as a pg-style pool). Kysely's PostgresPool interface is a
 * structural subset of pg's Pool, explicitly declared without a pg
 * dependency. Neon's Pool matches it at runtime (connect / end / options +
 * query(text, values) returning rows/command/rowCount); its TypeScript types
 * are wider (command: string, rowCount: number | null, no cursor overload),
 * hence the single documented assertion below. Runtime query behaviour is
 * verified when live login is enabled in a later approved stage — not now.
 */

import { Pool } from "@neondatabase/serverless";
import { betterAuth, type BetterAuthOptions } from "better-auth";

import { buildAuthOptions, type AuthEnv } from "./authConfig.ts";

type AuthInstance = ReturnType<typeof betterAuth>;

let instance: AuthInstance | null = null;

/**
 * Returns the shared better-auth instance, initializing it on first use.
 *
 * Fails closed with an honest message when the database URL is missing;
 * the route handler turns initialization failures into a 503 response.
 * Never call this at module scope — see the header comment.
 */
export function getAuth(env: AuthEnv = process.env): AuthInstance {
  if (instance) return instance;

  const connectionString = env.DATABASE_URL;
  if (!connectionString) {
    throw new Error("DATABASE_URL is not configured");
  }

  const pool = new Pool({ connectionString });

  // Annotating the options as BetterAuthOptions keeps the instance type
  // stable (better-auth's Auth<T> is invariant in T).
  const options: BetterAuthOptions = {
    ...buildAuthOptions(env),
    // Single documented type bridge: see header comment. Runtime-compatible
    // by construction; verified live only when login is enabled later.
    database: pool as unknown as BetterAuthOptions["database"],
  };

  instance = betterAuth(options);

  return instance;
}
