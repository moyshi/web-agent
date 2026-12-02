import { NextResponse } from "next/server";
import { defaultEngine } from "@/agent/engine";
import { requireLoopback } from "@/transport/loopback-auth";
import { errorResponse, jsonError } from "@/transport/route-helpers";

export const dynamic = "force-dynamic";

/**
 * Fork via the SDK — resume + forkSession semantics.
 *
 * The SDK copies the transcript under a NEW session UUID; that UUID is the
 * fork's permanent id. The fork is registered right away (sidecar with the
 * source's workspace + model, started: true — its transcript exists), so
 * it is a real session, never an unknown id. Returns `{ sessionId, session }`;
 * the client navigates to /session/<sessionId>.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ sessionId: string }> }
) {
  const denied = requireLoopback(request);
  if (denied) return denied;

  const { sessionId } = await params;
  try {
    const source = await defaultEngine.openSession(sessionId);
    if (source.started === false) {
      return jsonError("Nothing to fork yet — this session has no messages.", 400);
    }
    const newSessionId = await defaultEngine.runner.forkSessionById(source.sessionId, source.workspacePath);
    const session = defaultEngine.sessionManager.registerSession(newSessionId, {
      workspacePath: source.workspacePath,
      model: source.model,
      permissionMode: source.permissionMode,
      effort: source.effort,
      started: true,
      isForkedFrom: source.sessionId,
      ...(source.theme ? { theme: source.theme } : {}),
    });
    defaultEngine.publishListRow(session.sessionId, "new");
    return NextResponse.json({ sessionId: session.sessionId, session });
  } catch (err) {
    return errorResponse(err);
  }
}
