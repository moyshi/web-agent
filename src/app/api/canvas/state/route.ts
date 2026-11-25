import { NextResponse } from "next/server";
import { defaultEngine } from "@/agent/engine";
import { normalizeBox } from "@/agent/box-names";
import { parseStatePatch } from "@/agent/canvas-state-file";
import { requireLoopback } from "@/transport/loopback-auth";
import { rejectNotLivePage } from "@/transport/live-page-guard";

export const dynamic = "force-dynamic";

/**
 * POST /api/canvas/state {sessionId, pageId, box?, patch}
 *
 * canvas.setState(patch) in a canvas page (also run by the agent through
 * run_js): the page postMessages the patch to the parent bridge, which is
 * the only caller here. The patch is merged into the canvas's state.json
 * (no page reload; engine.setCanvasState). Only the session's live page
 * may post (409 otherwise). Answers {state} or {error}.
 */
export async function POST(request: Request) {
  const denied = requireLoopback(request);
  if (denied) return denied;

  let body: { sessionId?: unknown; pageId?: unknown; box?: unknown; patch?: unknown };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const { sessionId, pageId, box: rawBox, patch: rawPatch } = body ?? {};
  if (typeof sessionId !== "string" || !sessionId) {
    return NextResponse.json({ error: "Missing sessionId" }, { status: 400 });
  }
  if (!defaultEngine.resolveSession(sessionId)) {
    return NextResponse.json({ error: `Unknown session ${sessionId}` }, { status: 404 });
  }
  const notLive = rejectNotLivePage(sessionId, pageId);
  if (notLive) return notLive;
  let box: string;
  try {
    box = normalizeBox(rawBox);
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : String(err) }, { status: 400 });
  }
  const patch = parseStatePatch(rawPatch);
  if (!patch.ok) return NextResponse.json({ error: patch.error }, { status: 400 });

  const result = defaultEngine.setCanvasState(sessionId, box, patch.patch);
  if (!result.ok) return NextResponse.json({ error: result.error }, { status: 422 });
  return NextResponse.json({ state: result.state });
}
