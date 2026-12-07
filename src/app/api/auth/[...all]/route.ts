/**
 * Better Auth's Next.js route handler (Task 20 — initial setup).
 *
 * Mounted as a catch-all at /api/auth/*. The static Facebook platform
 * connection routes (api/auth/facebook and api/auth/facebook/callback) are
 * more specific than this catch-all and keep precedence — they are not
 * touched by this file.
 *
 * Handlers are built lazily on the first request: better-auth initialization
 * throws in production when BETTER_AUTH_SECRET is missing, and `next build`
 * must stay free of secrets and database access. An initialization failure
 * is answered with an honest 503 instead of a stack trace.
 */

import { toNextJsHandler } from "better-auth/next-js";

import { getAuth } from "@/lib/server/auth";

type Handlers = ReturnType<typeof toNextJsHandler>;

let cachedHandlers: Handlers | null = null;
let initFailed = false;

function tryGetHandlers(): Handlers | null {
  if (cachedHandlers) return cachedHandlers;
  if (initFailed) return null;

  try {
    cachedHandlers = toNextJsHandler(getAuth());
    return cachedHandlers;
  } catch (error) {
    // Message only — never echo config values or stack traces to clients.
    initFailed = true;
    console.error(
      `[auth] Better Auth initialization failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return null;
  }
}

function notConfigured(): Response {
  return Response.json(
    { success: false, message: "Authentication is not configured" },
    { status: 503, headers: { "Cache-Control": "no-store" } },
  );
}

export async function GET(request: Request): Promise<Response> {
  const handlers = tryGetHandlers();
  if (!handlers) return notConfigured();
  return handlers.GET(request);
}

export async function POST(request: Request): Promise<Response> {
  const handlers = tryGetHandlers();
  if (!handlers) return notConfigured();
  return handlers.POST(request);
}
