import { NextResponse } from "next/server";
import { defaultEngine } from "@/agent/engine";
import { requireLoopback } from "@/transport/loopback-auth";
import { rejectNotLivePage } from "@/transport/live-page-guard";

export const dynamic = "force-dynamic";

/**
 * run_js reply path: the session's live page runs the agent's code (SSE
 * `canvas.run_js`) and POSTs its { ok, result, logs, error } here; it
 * resolves the agent's run_js call. Other pages get 409; a late reply
 * `accepted: false`.
 */
export async function POST(request: Request) {
  const denied = requireLoopback(request);
  if (denied) return denied;

  let body: { sessionId?: unknown; pageId?: unknown; requestId?: unknown; result?: unknown };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const { sessionId, pageId, requestId, result } = body ?? {};
  if (typeof sessionId !== "string" || !sessionId || typeof requestId !== "string" || !requestId) {
    return NextResponse.json({ error: "Missing sessionId or requestId" }, { status: 400 });
  }
  if (!defaultEngine.resolveSession(sessionId)) {
    return NextResponse.json({ error: `Unknown session ${sessionId}` }, { status: 404 });
  }
  const notLive = rejectNotLivePage(sessionId, pageId);
  if (notLive) return notLive;
  const accepted = defaultEngine.deliverRunJsResult(sessionId, requestId, result);
  return NextResponse.json({ accepted });
}
