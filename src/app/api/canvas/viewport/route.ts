import { NextResponse } from "next/server";
import { defaultEngine } from "@/agent/engine";
import { requireLoopback } from "@/transport/loopback-auth";
import { errorResponse, jsonError, nonEmptyString, readJsonObject } from "@/transport/route-helpers";
import { MAIN_BOX, normalizeBox } from "@/agent/box-names";

/**
 * Viewport awareness (canvas protocol):
 * The canvas iframe measures itself (on load + resize, debounced in
 * runtime.js) and reports its live pixel size here. The adapter stores the
 * latest size per session and includes it in render tool results, so the
 * agent always knows the actual screen it is rendering into. Every report
 * is stored: dropping one could drop the LAST size of a resize.
 */
export async function POST(request: Request) {
  const denied = requireLoopback(request);
  if (denied) return denied;

  const body = await readJsonObject(request);
  if (body instanceof Response) return body;
  const sessionId = nonEmptyString(body.sessionId);
  if (!sessionId) return jsonError("Missing sessionId", 400);
  if (!defaultEngine.resolveSession(sessionId)) return jsonError(`Unknown session ${sessionId}`, 404);
  let box: string;
  try {
    box = normalizeBox(body.box);
  } catch (err) {
    return errorResponse(err, 400);
  }
  const isHidden = box !== MAIN_BOX && body.hidden === true;
  const w = Math.round(Number(body.width));
  const h = Math.round(Number(body.height));
  // A hidden box may report 0×0 — the store keeps its last-known size.
  const sizeOk = Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0;
  if (!sizeOk && !isHidden) return jsonError("Invalid viewport dimensions", 400);

  const size = { width: sizeOk ? w : 0, height: sizeOk ? h : 0, ...(isHidden ? { hidden: true } : {}) };
  defaultEngine.setCanvasViewport(sessionId, size, box);
  return NextResponse.json({ status: "ok", box, viewport: defaultEngine.getCanvasViewport(sessionId, box) ?? size });
}
