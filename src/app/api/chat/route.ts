import { NextResponse } from "next/server";
import { defaultEngine } from "@/agent/engine";
import { SteerError } from "@/agent/sdk-runner";
import { requireLoopback } from "@/transport/loopback-auth";
import { errorResponse, jsonError, nonEmptyString, readJsonObject } from "@/transport/route-helpers";
import { normalizeBox } from "@/agent/box-names";
import { readAttachmentPaths, withAttachments } from "@/shared/attachments";

export const dynamic = "force-dynamic";

/**
 * The Activity panel's per-agent message box. `box` omitted / "main" → the
 * main agent; a box name → that sub-agent. `attachments` (optional) = paths
 * from POST /api/sessions/<id>/uploads, appended as an "Attached:" block (a
 * message may be files only). No streaming response — the turn
 * is visible via SSE in the activity panel.
 */
export async function POST(request: Request) {
  const denied = requireLoopback(request);
  if (denied) return denied;

  const body = await readJsonObject(request);
  if (body instanceof Response) return body;

  const sessionId = nonEmptyString(body.sessionId);
  const raw = body.message ?? body.text;
  const attachments = readAttachmentPaths(body.attachments);
  if (!sessionId) return jsonError("Missing sessionId", 400);
  if (!Array.isArray(attachments)) return jsonError(attachments.error, 400);
  // Uploaded files reach the agent as paths under "Attached:" (it Reads them).
  const text = withAttachments(typeof raw === "string" ? raw : "", attachments);
  if (!text) return jsonError("Missing message", 400);
  if (!defaultEngine.resolveSession(sessionId)) return jsonError(`Unknown session ${sessionId}`, 404);
  let box: string;
  try {
    box = normalizeBox(body.box);
  } catch (err) {
    return errorResponse(err, 400);
  }

  // Busy agent → the text steers the running turn (D5); idle → new turn.
  // A steer that cannot be delivered is an error, never a queue.
  let sent: ReturnType<typeof defaultEngine.sendAgentMessage>;
  try {
    sent = defaultEngine.sendAgentMessage(sessionId, box, text);
  } catch (err) {
    return errorResponse(err, err instanceof SteerError ? 409 : 500);
  }
  if (sent.mode === "ended") return jsonError(`Sub-agent "${box}" has ended`, 409);
  // Fire-and-forget: the turn (and any SDK error) is reported over SSE.
  void sent.turn.catch((err) => {
    console.warn("[chat] submit failed", err);
  });

  return NextResponse.json({
    status: "accepted",
    box,
    delivery: sent.mode,
    ...(sent.mode === "steered" ? { steered: true } : {}),
  });
}
