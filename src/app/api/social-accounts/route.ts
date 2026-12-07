import { NextResponse } from "next/server";
import { getSocialAccounts } from "@/lib/db";
import { resolveUserId } from "@/lib/server/session";

export async function GET(request: Request) {
  try {
    // Caller identity from the centralized session module (Task 23):
    // genuine Better Auth session only, no fallback identity.
    const userId = await resolveUserId(request.headers);

    if (userId === null) {
      // Fail closed: no validated session, no identity, no query.
      return NextResponse.json(
        { success: false, message: "Authentication required" },
        { status: 401 }
      );
    }

    const accounts = await getSocialAccounts(userId);

    // Allowlist instead of SELECT *: token material never leaves the
    // server, even sealed. The UI only needs identity fields, and a new
    // secret column added later stays private by default.
    return NextResponse.json({
      success: true,
      accounts: accounts.map((row) => ({
        id: row.id,
        platform: row.platform,
        platform_user_id: row.platform_user_id,
        account_name: row.account_name,
        token_expires_at: row.token_expires_at,
        created_at: row.created_at,
      })),
    });
  } catch {
    return NextResponse.json(
      { success: false, message: "Failed to fetch social accounts" },
      { status: 500 }
    );
  }
}
