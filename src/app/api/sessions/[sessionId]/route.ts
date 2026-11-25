import { NextResponse } from "next/server";
import { defaultEngine } from "@/agent/engine";
import { validateLoopbackRequest } from "@/transport/loopback-auth";

export const dynamic = "force-dynamic";

/**
 * Live canvas: per-session state + delete.
 *
 * GET    /api/sessions/:id → reconstructed ACTIVITY history. Canvas
 *                            state is not replayed from the transcript —
 *                            bootstrap reads the agent's entry file on disk.
 * DELETE /api/sessions/:id → close the session's queries, sidecar drop,
 *                            then sdk.deleteSession.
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
  const canonicalId = defaultEngine.canonical(sessionId);

  try {
    const result = await defaultEngine.rebuildCanvasFromTranscript(sessionId);
    return NextResponse.json({
      sessionId: canonicalId,
      activities: result.activities,
      sawTranscript: result.sawTranscript,
    });
  } catch (err) {
    return NextResponse.json(
      {
        sessionId: canonicalId,
        error: err instanceof Error ? err.message : String(err),
        activities: [],
        sawTranscript: false,
      },
      { status: 404 }
    );
  }
}

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ sessionId: string }> }
) {
  const check = validateLoopbackRequest(request);
  if (!check.authenticated) {
    return NextResponse.json({ error: check.reason }, { status: 403 });
  }

  const { sessionId } = await params;
  try {
    await defaultEngine.deleteSession(sessionId);
    return NextResponse.json({ status: "deleted" });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 500 }
    );
  }
}