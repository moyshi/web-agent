import { NextResponse } from "next/server";
import { defaultEngine } from "@/agent/engine";
import { NotFoundError } from "@/shared/errors";
import { validateLoopbackRequest } from "@/transport/loopback-auth";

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
  const check = validateLoopbackRequest(request);
  if (!check.authenticated) {
    return NextResponse.json({ error: check.reason }, { status: 403 });
  }

  const { sessionId } = await params;
  try {
    const source = await defaultEngine.openSession(sessionId);
    if (source.started === false) {
      return NextResponse.json(
        { error: "Nothing to fork yet — this session has no messages." },
        { status: 400 }
      );
    }
    const newSessionId = await defaultEngine.runner.forkSessionById(
      source.sessionId,
      source.workspacePath
    );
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
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: err instanceof NotFoundError ? 404 : 500 }
    );
  }
}
