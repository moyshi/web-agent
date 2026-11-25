import { NextResponse } from "next/server";
import { defaultEngine } from "@/agent/engine";
import { validateLoopbackRequest } from "@/transport/loopback-auth";
import { rejectNotLivePage } from "@/transport/live-page-guard";

export const dynamic = "force-dynamic";

/**
 * Resolves an inline overlay approval card of `sessionId`. Only
 * the session's live page may answer (409 otherwise); a card that already
 * ended (e.g. interrupted) gets { resolved: false } (stale).
 */
export async function POST(request: Request) {
  const check = validateLoopbackRequest(request);
  if (!check.authenticated) {
    return NextResponse.json({ error: check.reason }, { status: 403 });
  }

  let body: {
    sessionId?: string;
    pageId?: string;
    requestId?: string;
    decision?: "allow_once" | "allow_always" | "deny";
    reason?: string;
  } = {};
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  if (!body.sessionId || !body.requestId || !body.decision) {
    return NextResponse.json(
      { error: "Missing sessionId, requestId or decision" },
      { status: 400 }
    );
  }
  const notLive = rejectNotLivePage(body.sessionId, body.pageId);
  if (notLive) return notLive;
  // The card must be one of this session's.
  if (!defaultEngine.broker.listPending(defaultEngine.canonical(body.sessionId)).some((p) => p.requestId === body.requestId)) {
    return NextResponse.json({ status: "stale", resolved: false });
  }

  const resolved = defaultEngine.resolveDecision({
    requestId: body.requestId,
    decision: body.decision,
    reason: body.reason,
  });

  return NextResponse.json({ status: resolved ? "resolved" : "stale", resolved });
}
