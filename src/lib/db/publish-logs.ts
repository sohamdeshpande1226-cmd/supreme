import { sql } from "./index";

export async function getPublishLogs(postId: string) {
  return await sql`
    SELECT *
    FROM publish_logs
    WHERE scheduled_post_id = ${postId}
    ORDER BY created_at DESC
  `;
}

/**
 * Appends one outcome row. Written BEFORE the matching status update so an
 * interrupted tick can be healed from this record on the next run.
 *
 * `responseMessage` carries the honest outcome text (Facebook post id or the
 * failure reason) — the caller must never place token material in it.
 */
export async function insertPublishLog(input: {
  scheduledPostId: string;
  platform: string;
  status: string;
  responseMessage: string | null;
  published: boolean;
}) {
  const rows = await sql`
    INSERT INTO publish_logs
      (scheduled_post_id, platform, status, response_message, published_at)
    VALUES (
      ${input.scheduledPostId}::uuid,
      ${input.platform},
      ${input.status},
      ${input.responseMessage},
      ${input.published ? new Date().toISOString() : null}
    )
    RETURNING id
  `;

  return rows[0];
}

/** Status of the newest outcome row for a post, or null when none exists. */
export async function getLatestPublishLogStatus(
  scheduledPostId: string,
): Promise<string | null> {
  const rows = await sql`
    SELECT status
    FROM publish_logs
    WHERE scheduled_post_id = ${scheduledPostId}::uuid
    ORDER BY created_at DESC, id DESC
    LIMIT 1
  `;

  return rows.length > 0 ? String(rows[0].status) : null;
}

/** Response message of the newest outcome row, or null when none exists. */
export async function getLatestPublishLogMessage(
  scheduledPostId: string,
): Promise<string | null> {
  const rows = await sql`
    SELECT response_message
    FROM publish_logs
    WHERE scheduled_post_id = ${scheduledPostId}::uuid
    ORDER BY created_at DESC, id DESC
    LIMIT 1
  `;

  return rows.length > 0 ? (rows[0].response_message ?? null) : null;
}

/** True when a post already carries a log row with this status (dedup). */
export async function hasPublishLogWithStatus(
  scheduledPostId: string,
  status: string,
): Promise<boolean> {
  const rows = await sql`
    SELECT 1
    FROM publish_logs
    WHERE scheduled_post_id = ${scheduledPostId}::uuid
      AND status = ${status}
    LIMIT 1
  `;

  return rows.length > 0;
}

/**
 * How many 'failed' log rows a post already carries. The publishing tick
 * uses this to count the attempts it has against its retry budget — the
 * 'failed' semantics is one write per attempt. No separate counter column
 * is needed; the history we already persist is the count.
 */
export async function countFailedLogs(
  scheduledPostId: string,
): Promise<number> {
  const rows = await sql`
    SELECT count(*)::int AS failures
    FROM publish_logs
    WHERE scheduled_post_id = ${scheduledPostId}::uuid
      AND status = ${'failed'}
  `;

  return Number(rows[0]?.failures ?? 0);
}