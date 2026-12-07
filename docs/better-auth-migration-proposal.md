# Better Auth — migration SQL proposal (Task 20)

**STATUS: PROPOSAL ONLY — NOT EXECUTED.** No database was contacted while
preparing this file. Nothing has been created, altered, or dropped; no rows
were written. Running any statement below requires explicit approval and a
manual execution in the Neon SQL console (or an equivalent reviewed path).

Scope: the four Better Auth core tables for Supreme AI's authentication
stage. **Existing application data is untouched**: `scheduled_posts`,
`social_accounts`, and `publish_logs` are not modified, and no existing row
is updated or deleted by anything in this proposal.

---

## 0. Prerequisites (before any execution)

1. **`BETTER_AUTH_SECRET`** — generate a ≥32-char secret and put it in
   `.env.local` (never commit it, never prefix with `NEXT_PUBLIC_`):
   `npx auth secret` or `openssl rand -base64 32`.
   Without it, production requests to `/api/auth/*` answer 503 (fail closed)
   by design — see `src/lib/server/auth.ts`.
2. **Approval** of this proposal (and of the optional sections separately).
3. Take a Neon backup / restore point before running DDL.

## 1. Core tables (Better Auth 1.7.18)

Types and defaults below are faithful to better-auth's own migration
compiler for PostgreSQL (`string → text`, `date → timestamptz`,
`boolean → boolean`, default `id → text`, function date defaults →
`CURRENT_TIMESTAMP`, static defaults are not emitted in CREATE TABLE).
`IF NOT EXISTS` is added so a reviewed manual run is idempotent.

```sql
-- 1/4 user
CREATE TABLE IF NOT EXISTS "user" (
  "id"            text PRIMARY KEY NOT NULL,
  "name"          text NOT NULL,
  "email"         text NOT NULL UNIQUE,
  "emailVerified" boolean NOT NULL,          -- better-auth always writes this column
  "image"         text,
  "createdAt"     timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"     timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- 2/4 session (depends on user)
CREATE TABLE IF NOT EXISTS "session" (
  "id"        text PRIMARY KEY NOT NULL,
  "expiresAt" timestamptz NOT NULL,
  "token"     text NOT NULL UNIQUE,
  "createdAt" timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" timestamptz NOT NULL,          -- set by better-auth on insert
  "ipAddress" text,
  "userAgent" text,
  "userId"    text NOT NULL REFERENCES "user" ("id") ON DELETE CASCADE
);

-- 3/4 account (depends on user)
CREATE TABLE IF NOT EXISTS "account" (
  "id"                   text PRIMARY KEY NOT NULL,
  "accountId"            text NOT NULL,
  "providerId"           text NOT NULL,
  "userId"               text NOT NULL REFERENCES "user" ("id") ON DELETE CASCADE,
  "accessToken"          text,
  "refreshToken"         text,
  "idToken"              text,
  "accessTokenExpiresAt" timestamptz,
  "refreshTokenExpiresAt" timestamptz,
  "scope"                text,
  "password"             text,
  "createdAt"            timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"            timestamptz NOT NULL   -- set by better-auth on insert
);

-- 4/4 verification (independent)
CREATE TABLE IF NOT EXISTS "verification" (
  "id"        text PRIMARY KEY NOT NULL,
  "identifier" text NOT NULL,
  "value"     text NOT NULL,
  "expiresAt" timestamptz NOT NULL,
  "createdAt" timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Indexes (names follow better-auth's convention: table_columns_kind)
CREATE INDEX IF NOT EXISTS "session_userId_idx"       ON "session" ("userId");
CREATE INDEX IF NOT EXISTS "account_userId_idx"       ON "account" ("userId");
CREATE INDEX IF NOT EXISTS "verification_identifier_idx" ON "verification" ("identifier");
```

Notes:

- **No `rateLimit` table**: better-auth's limiter runs on its default
  in-memory storage (our config does not set `rateLimit.storage =
  "database"`). Add that table only if the config ever changes.
- **No plugin tables**: no plugins are configured at this stage.
- Unique constraints created inline (`user.email`, `session.token`) receive
  PostgreSQL's default names (`user_email_key`, `session_token_key`).
- After execution, the schema can be double-checked by temporarily flipping
  `advanced.database.validateSchema` to `true` in `src/lib/server/auth.ts`
  config (a separate, reviewed change) — never in this proposal.

## 2. OPTIONAL — seed the existing development identity (needs approval)

Only if the later identity swap keeps existing rows pointing at
`user_id = 'test-user'` (Task 19 Option 1 — zero mutation of existing
rows). Creates exactly one clearly-synthetic row:

```sql
INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt")
VALUES ('test-user', 'Development Identity', 'test-user@localhost.invalid', false, now(), now())
ON CONFLICT ("id") DO NOTHING;
```

## 3. OPTIONAL — AUD-010 uniqueness on social accounts (needs approval)

Closes audit finding AUD-010 (duplicate connection rows) without touching
any existing row values; fails only if exact duplicates already exist, in
which case de-duplicate first (reviewed separately):

```sql
CREATE UNIQUE INDEX IF NOT EXISTS "social_accounts_user_platform_unique"
  ON social_accounts (user_id, platform, platform_user_id);
```

## 4. What this proposal deliberately does NOT do

- No `DROP`/`TRUNCATE`/`ALTER` of any existing table; no `UPDATE`/`DELETE`
  of any existing row.
- No changes to `.env.local` (secret generation is a manual, operator step).
- No migration tooling is added to the repo (there is none today; execution
  stays manual and reviewed).
- No live login is enabled by executing this — providers remain disabled in
  config until their own approval.
