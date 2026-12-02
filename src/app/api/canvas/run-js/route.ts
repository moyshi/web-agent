import { NextResponse } from "next/server";
import { defaultEngine } from "@/agent/engine";
import { requireLoopback } from "@/transport/loopback-auth";
import { rejectNotLivePage } from "@/transport/live-page-guard";
import { jsonError, nonEmptyString, readJsonObject } from "@/transport/route-helpers";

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

  const body = await readJsonObject(request);
  if (body instanceof Response) return body;
  const sessionId = nonEmptyString(body.sessionId);
  const requestId = nonEmptyString(body.requestId);
  if (!sessionId || !requestId) return jsonError("Missing sessionId or requestId", 400);
  if (!defaultEngine.resolveSession(sessionId)) return jsonError(`Unknown session ${sessionId}`, 404);
  const notLive = rejectNotLivePage(sessionId, body.pageId);
  if (notLive) return notLive;
  return NextResponse.json({ accepted: defaultEngine.deliverRunJsResult(sessionId, requestId, body.result) });
}
