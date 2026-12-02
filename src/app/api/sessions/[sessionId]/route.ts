import { NextResponse } from "next/server";
import { defaultEngine } from "@/agent/engine";
import { RendererError } from "@/shared/errors";
import { requireLoopback } from "@/transport/loopback-auth";
import { dropSessionReplayBuffer } from "@/transport/replay-buffer";
import { errorMessage, errorResponse } from "@/transport/route-helpers";

export const dynamic = "force-dynamic";

/**
 * Live canvas: per-session state + delete.
 *
 * GET    /api/sessions/:id → reconstructed ACTIVITY history. Canvas
 *                            state is not replayed from the transcript —
 *                            bootstrap reads the agent's entry file on disk.
 *                            Unknown session → 404; a failed read → 500.
 * DELETE /api/sessions/:id → close the session's queries, sidecar drop,
 *                            then sdk.deleteSession.
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ sessionId: string }> }
) {
  const denied = requireLoopback(request);
  if (denied) return denied;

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
      { sessionId: canonicalId, error: errorMessage(err), activities: [], sawTranscript: false },
      { status: err instanceof RendererError ? err.statusCode : 500 }
    );
  }
}

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ sessionId: string }> }
) {
  const denied = requireLoopback(request);
  if (denied) return denied;

  const { sessionId } = await params;
  try {
    await defaultEngine.deleteSession(sessionId);
    dropSessionReplayBuffer(defaultEngine.canonical(sessionId));
    return NextResponse.json({ status: "deleted" });
  } catch (err) {
    return errorResponse(err);
  }
}
