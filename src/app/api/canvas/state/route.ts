import { NextResponse } from "next/server";
import { defaultEngine } from "@/agent/engine";
import { normalizeBox } from "@/agent/box-names";
import { parseStatePatch } from "@/agent/canvas-state-file";
import { requireLoopback } from "@/transport/loopback-auth";
import { rejectNotLivePage } from "@/transport/live-page-guard";
import { errorResponse, jsonError, nonEmptyString, readJsonObject } from "@/transport/route-helpers";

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

  const body = await readJsonObject(request);
  if (body instanceof Response) return body;
  const sessionId = nonEmptyString(body.sessionId);
  if (!sessionId) return jsonError("Missing sessionId", 400);
  if (!defaultEngine.resolveSession(sessionId)) return jsonError(`Unknown session ${sessionId}`, 404);
  const notLive = rejectNotLivePage(sessionId, body.pageId);
  if (notLive) return notLive;
  let box: string;
  try {
    box = normalizeBox(body.box);
  } catch (err) {
    return errorResponse(err, 400);
  }
  const patch = parseStatePatch(body.patch);
  if (!patch.ok) return jsonError(patch.error, 400);

  const result = defaultEngine.setCanvasState(sessionId, box, patch.patch);
  if (!result.ok) return jsonError(result.error, 422);
  return NextResponse.json({ state: result.state });
}
