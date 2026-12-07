import type { QueryRows } from "@neondatabase/serverless";

export async function getSocialAccounts(userId: string) {
  const exec = await getRealExec();
  return await exec`
    SELECT *
    FROM social_accounts
    WHERE user_id = ${userId}
    ORDER BY created_at DESC
  `;
}

/** One account by id (the publishing tick resolves the post's target here). */
export async function getSocialAccount(id: string) {
  const exec = await getRealExec();
  const rows = await exec`
    SELECT *
    FROM social_accounts
    WHERE id = ${id}::uuid
  `;

  return rows[0] ?? null;
}

export interface SaveSocialAccountInput {
  userId: string;
  /** "facebook" today; "instagram"/"youtube" once their scopes are verified. */
  platform: string;
  /** Platform's own id for the account (Facebook Page id). */
  platformUserId: string;
  accountName?: string | null;
  /** AES-256-GCM sealed payload from lib/social/tokenCrypto — never plaintext. */
  encryptedToken: string;
  /** ISO timestamp for when the stored token should be considered stale. */
  tokenExpiresAt?: string | null;
}

/**
 * The tagged-template SQL executor this module writes against. The row
 * type matches the real client exactly (QueryRows<false>), so callers
 * see no change; the upsert tests inject a recorder through the optional
 * `exec` parameter so the UPDATE-then-INSERT contract is proven
 * behaviourally WITHOUT a database, a network or a migration (Task 31R/M1).
 */
export type SqlExecutor = (
  strings: TemplateStringsArray,
  ...values: unknown[]
) => Promise<QueryRows<false>>;

/**
 * The real client from ./index, resolved on first use and cached.
 *
 * The import is deliberately lazy: this module can be loaded on its own
 * (the upsert tests do exactly that) without constructing a database
 * client or requiring DATABASE_URL at module load. In the app ./index is
 * already in the module graph, so resolution is a no-op — and a missing
 * DATABASE_URL still fails closed, at the first statement instead of at
 * import time.
 */
let realExec: SqlExecutor | null = null;

async function getRealExec(): Promise<SqlExecutor> {
  if (realExec === null) {
    const { sql } = await import("./index");
    realExec = (strings, ...values) => sql(strings, ...values);
  }
  return realExec;
}

/**
 * Stores (or refreshes) one connected social account.
 *
 * The table has no unique constraint on (user_id, platform, platform_user_id),
 * so the helper updates an existing row first and inserts only when there is
 * none. Updating in place preserves the row's uuid — scheduled_posts holds a
 * foreign key to social_accounts.id, and deleting/re-inserting would either
 * break that link or fail the constraint. A reconnect therefore NEVER
 * creates a duplicate record: the UPDATE is keyed on exactly
 * (user_id, platform, platform_user_id) and returns the same id.
 *
 * `encryptedToken` is stored as-is into the TEXT access_token column; callers
 * are responsible for sealing it with encryptToken first (see the OAuth
 * callback). This function never logs or returns the token value.
 */
export async function saveSocialAccount(
  input: SaveSocialAccountInput,
  exec?: SqlExecutor,
) {
  // Production passes nothing: the real client resolves on first use
  // (getRealExec above). Tests inject a recorder — no client, no
  // environment, no connection is ever touched on their path.
  const run = exec ?? (await getRealExec());

  const updated = await run`
    UPDATE social_accounts
    SET account_name = ${input.accountName ?? null},
        access_token = ${input.encryptedToken},
        token_expires_at = ${input.tokenExpiresAt ?? null},
        updated_at = now()
    WHERE user_id = ${input.userId}
      AND platform = ${input.platform}
      AND platform_user_id = ${input.platformUserId}
    RETURNING *
  `;

  if (updated.length > 0) {
    return updated[0];
  }

  const inserted = await run`
    INSERT INTO social_accounts
      (user_id, platform, platform_user_id, account_name, access_token, token_expires_at)
    VALUES (
      ${input.userId},
      ${input.platform},
      ${input.platformUserId},
      ${input.accountName ?? null},
      ${input.encryptedToken},
      ${input.tokenExpiresAt ?? null}
    )
    RETURNING *
  `;

  return inserted[0];
}