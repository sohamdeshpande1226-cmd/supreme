import { NextResponse } from "next/server";
import { getOwnedScheduledPost, getPublishLogs } from "@/lib/db";
import { resolveUserId } from "@/lib/server/session";
import { resolvePublishLogsRequest } from "@/lib/social/publishLogsRequest";

/**
 * GET /api/publish-logs?postId=<uuid>
 *
 * Returns the publishing outcome rows for ONE scheduled post. The post must
 * belong to the current authenticated user; a missing or malformed id is
 * 400, an unowned/unknown id is 404. Validation and ownership live in
 * resolvePublishLogsRequest so they stay unit-tested. Caller identity comes
 * from the centralized session module (Task 23: genuine session only — an
 * unauthenticated caller gets 401 and the lookup never runs).
 */
export async function GET(request: Request) {
  const postId = new URL(request.url).searchParams.get("postId");

  const userId = await resolveUserId(request.headers);

  if (userId === null) {
    // Fail closed (Task 23): no validated session, no identity — the
    // ownership lookup below never runs without a real user id.
    return NextResponse.json(
      { success: false, message: "Authentication required" },
      { status: 401 },
    );
  }

  const result = await resolvePublishLogsRequest(
    postId,
    userId,
    {
      getOwnedPost: (id, userId) => getOwnedScheduledPost(id, userId),
      getLogs: (id) => getPublishLogs(id),
    },
  );

  return NextResponse.json(result.body, { status: result.status });
}
