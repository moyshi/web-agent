import { NextResponse } from "next/server";
import { defaultEngine } from "@/agent/engine";
import { requireLoopback } from "@/transport/loopback-auth";
import { errorResponse } from "@/transport/route-helpers";

export const dynamic = "force-dynamic";

/**
 * Context-window usage for the session's main agent (the data behind
 * Claude Code's /context): SDK `query.getContextUsage()`. A running session
 * answers from its live query; an idle one from a non-persisting probe.
 * `?detail=full` = exact per-category token counts (slow); default summary.
 * Errors surface as-is — no fallback numbers.
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ sessionId: string }> }
) {
  const denied = requireLoopback(request);
  if (denied) return denied;

  const { sessionId } = await params;
  try {
    const session = await defaultEngine.openSession(sessionId);
    const detail = new URL(request.url).searchParams.get("detail") === "full" ? "full" : "summary";
    return NextResponse.json({ usage: await defaultEngine.runner.getContextUsage(session.sessionId, detail) });
  } catch (err) {
    return errorResponse(err);
  }
}
