import { NextResponse } from "next/server";
import { defaultEngine } from "@/agent/engine";
import { requireLoopback } from "@/transport/loopback-auth";
import { rejectNotLivePage } from "@/transport/live-page-guard";
import { errorResponse, jsonError, nonEmptyString, readJsonObject } from "@/transport/route-helpers";

export const dynamic = "force-dynamic";

/**
 * POST /api/sessions/:id/background-tasks/stop  { taskId, pageId }
 *
 * ■ on one row of the Activity panel's Background strip: stops that one
 * background task of the main agent's query (query.stopTask). The turn, the
 * other tasks and the sub-agents keep running. Only the session's live page
 * may stop (409 otherwise); a task that is not running → 404.
 */
export async function POST(request: Request, { params }: { params: Promise<{ sessionId: string }> }) {
  const denied = requireLoopback(request);
  if (denied) return denied;

  const { sessionId } = await params;
  const body = await readJsonObject(request);
  if (body instanceof Response) return body;
  const taskId = nonEmptyString(body.taskId);
  if (!taskId) return jsonError("Missing taskId", 400);
  if (!defaultEngine.resolveSession(sessionId)) return jsonError(`Unknown session ${sessionId}`, 404);
  const notLive = rejectNotLivePage(sessionId, body.pageId);
  if (notLive) return notLive;

  try {
    await defaultEngine.stopBackgroundTask(sessionId, taskId);
    return NextResponse.json({ status: "stopped", taskId });
  } catch (err) {
    return errorResponse(err);
  }
}
