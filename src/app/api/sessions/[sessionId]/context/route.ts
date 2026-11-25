import { NextResponse } from "next/server";
import { defaultEngine } from "@/agent/engine";
import { NotFoundError } from "@/shared/errors";
import { validateLoopbackRequest } from "@/transport/loopback-auth";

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
  const check = validateLoopbackRequest(request);
  if (!check.authenticated) {
    return NextResponse.json({ error: check.reason }, { status: 403 });
  }

  const { sessionId } = await params;
  try {
    const session = await defaultEngine.openSession(sessionId);
    const detail = new URL(request.url).searchParams.get("detail") === "full" ? "full" : "summary";
    const usage = await defaultEngine.runner.getContextUsage(session.sessionId, detail);
    return NextResponse.json({ usage });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: err instanceof NotFoundError ? 404 : 500 }
    );
  }
}
