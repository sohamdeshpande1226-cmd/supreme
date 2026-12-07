import { sql } from "./index";

export async function getScheduledPosts(userId: string) {
  return await sql`
    SELECT *
    FROM scheduled_posts
    WHERE user_id = ${userId}
    ORDER BY scheduled_at ASC
  `;
}

/**
 * Text posts that are due right now and still waiting to publish, oldest
 * first.
 *
 * `media_url IS NULL` is the AUD-003 fix (Task 16): media rows are never
 * candidates for the text tick, so they can no longer occupy this query's
 * LIMIT window and starve the text posts behind them. Media rows are
 * scanned (for skip-logging only) by getDueMediaPosts below.
 */
export async function getDueScheduledPosts(now: Date, limit: number) {
  return await sql`
    SELECT *
    FROM scheduled_posts
    WHERE status = 'pending'
      AND scheduled_at <= ${now.toISOString()}
      AND media_url IS NULL
    ORDER BY scheduled_at ASC
    LIMIT ${limit}
  `;
}

/**
 * Due media posts that have NOT been skip-logged yet, oldest first and
 * strictly bounded (Task 16, AUD-003).
 *
 * This is the separate bounded query that owns skipped-media logging, so
 * the text tick's LIMIT window stays media-free. The NOT EXISTS filter
 * makes the scan make progress: rows already carrying their one 'skipped'
 * log drop out of the result, so each tick logs the NEXT unlogged batch
 * instead of re-reading the same oldest rows forever.
 */
export async function getDueMediaPosts(now: Date, limit: number) {
  return await sql`
    SELECT *
    FROM scheduled_posts
    WHERE status = 'pending'
      AND scheduled_at <= ${now.toISOString()}
      AND media_url IS NOT NULL
      AND NOT EXISTS (
        SELECT 1
        FROM publish_logs
        WHERE scheduled_post_id = scheduled_posts.id
          AND status = 'skipped'
      )
    ORDER BY scheduled_at ASC
    LIMIT ${limit}
  `;
}

/**
 * Atomically claims one post by flipping pending -> publishing.
 *
 * The `AND status = 'pending'` predicate makes this the single point of
 * duplicate prevention: when two cron instances race for the same post,
 * exactly one UPDATE matches and the other gets null back — it must then
 * skip the post entirely rather than publish it a second time.
 *
 * `AND scheduled_at <= now` is the AUD-005 fix (Task 16): the claim
 * rechecks the schedule INSIDE the same atomic statement, so a post the
 * user just rescheduled into the future during this tick's due->claim
 * window is not claimed and never publishes.
 */
export async function claimScheduledPost(id: string, now: Date) {
  const rows = await sql`
    UPDATE scheduled_posts
    SET status = 'publishing'
    WHERE id = ${id}::uuid
      AND status = 'pending'
      AND scheduled_at <= ${now.toISOString()}
    RETURNING *
  `;

  return rows[0] ?? null;
}

/** Terminal (or healing) status write. Never logs — see publish_logs. */
export async function setScheduledPostStatus(id: string, status: string) {
  await sql`
    UPDATE scheduled_posts
    SET status = ${status}
    WHERE id = ${id}::uuid
  `;
}

/** Ids currently mid-publish (claimed but not yet terminal). */
export async function getPublishingPostIds(): Promise<string[]> {
  const rows = await sql`
    SELECT id
    FROM scheduled_posts
    WHERE status = 'publishing'
    ORDER BY scheduled_at ASC
  `;

  return rows.map((row) => String(row.id));
}

/**
 * The post only when it exists AND belongs to `userId` — the ownership
 * gate for publish-log reads. Returns null both for an unknown id and for
 * someone else's post, so callers answer with one indistinguishable 404.
 * `id` must already have passed UUID validation (the cast would throw).
 */
export async function getOwnedScheduledPost(
  id: string,
  userId: string,
): Promise<{ id: string } | null> {
  const rows = await sql`
    SELECT id
    FROM scheduled_posts
    WHERE id = ${id}::uuid
      AND user_id = ${userId}
    LIMIT 1
  `;

  return rows.length > 0 ? { id: String(rows[0].id) } : null;
}