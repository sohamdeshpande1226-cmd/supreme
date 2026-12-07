/**
 * POST /api/chat — AI chat is temporarily unavailable.
 *
 * The previous AI provider integration was removed in full and no replacement provider is
 * wired yet. The route stays in place so the existing Chat and Content Writer
 * UI keeps working and receives an honest 503 instead of a fabricated reply.
 */

import { NextResponse } from "next/server";
import { AI_UNAVAILABLE_MESSAGE } from "@/lib/ai/unavailable";

export async function POST(): Promise<Response> {
  return NextResponse.json({ error: AI_UNAVAILABLE_MESSAGE }, { status: 503 });
}
