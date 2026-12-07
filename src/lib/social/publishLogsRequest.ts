/**
 * Pure request resolution for GET /api/publish-logs.
 *
 * The route stays a thin wrapper around this module so every response
 * decision — parameter validation, ownership, empty results and database
 * failure — is unit-tested without a server, a database or a secret.
 *
 * Body shapes are unchanged from the original endpoint:
 *   success: { success: true,  logs: [...] }
 *   failure: { success: false, message: "..." }
 */

/** Canonical UUID shape (same rule the scheduled-post routes use). */
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface PublishLogsDeps {
  /** The post when it exists AND belongs to `userId`, otherwise null. */
  getOwnedPost(postId: string, userId: string): Promise<{ id: string } | null>;
  /** Outcome rows for an already-authorised post, newest first. */
  getLogs(postId: string): Promise<unknown[]>;
}

export type PublishLogsBody =
  | { success: true; logs: unknown[] }
  | { success: false; message: string };

export interface PublishLogsResult {
  status: number;
  body: PublishLogsBody;
}

/**
 * Resolves `?postId=` into the endpoint's response.
 *
 * Order matters: parameters are validated BEFORE any database work, and
 * ownership is checked BEFORE logs are read — a caller can never learn
 * whether another user's post id exists (both outcomes answer 404).
 */
export async function resolvePublishLogsRequest(
  postIdParam: string | null,
  userId: string,
  deps: PublishLogsDeps,
): Promise<PublishLogsResult> {
  if (!postIdParam) {
    return {
      status: 400,
      body: { success: false, message: "postId is required" },
    };
  }

  if (!UUID_PATTERN.test(postIdParam)) {
    return {
      status: 400,
      body: { success: false, message: "Invalid post ID" },
    };
  }

  try {
    const post = await deps.getOwnedPost(postIdParam, userId);
    if (!post) {
      // Identical answer for "no such post" and "someone else's post":
      // the endpoint must not become an id-probing oracle.
      return {
        status: 404,
        body: { success: false, message: "Post not found" },
      };
    }

    const logs = await deps.getLogs(postIdParam);
    return { status: 200, body: { success: true, logs } };
  } catch {
    // Never echo the underlying error — it may carry connection details.
    return {
      status: 500,
      body: { success: false, message: "Failed to fetch publish logs" },
    };
  }
}
