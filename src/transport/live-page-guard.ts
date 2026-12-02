import { NextResponse } from "next/server";
import { defaultEngine } from "@/agent/engine";

/**
 * One live page per session: submits, approval decisions, run_js replies
 * and canvas state posts are taken only from the session's live page
 * (viewport reports carry no page id; the bridge sends them only while
 * live). Returns the 409 for any other page, else null.
 */
export function rejectNotLivePage(sessionId: string, pageId: unknown): NextResponse | null {
  if (defaultEngine.isLivePage(sessionId, pageId)) return null;
  return NextResponse.json(
    { error: "This session is open in another page.", notLivePage: true },
    { status: 409 }
  );
}
