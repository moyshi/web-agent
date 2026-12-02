import { NextResponse } from "next/server";
import { defaultEngine } from "@/agent/engine";
import { SteerError } from "@/agent/sdk-runner";
import { requireLoopback } from "@/transport/loopback-auth";
import { normalizeBox } from "@/agent/box-names";
import { rejectNotLivePage } from "@/transport/live-page-guard";
import { errorResponse, jsonError, nonEmptyString, readJsonObject } from "@/transport/route-helpers";

export const dynamic = "force-dynamic";

/**
 * The single canvas submit path.
 *
 * The iframe runtime postMessages to the parent page and ONLY the parent
 * bridge fetches here. There is no blocking canvas tool: a submit is the
 * target agent's next user message (engine.submitSlideAction):
 *   - main canvas → a new turn when idle, a steer into the running turn
 *     when busy (D5); welcome_prompt's textarea is sent as typed
 *   - a box (portal boxes decision #7) → that box agent's own session
 *     (steer / next turn), NEVER a main-agent prompt; 409 when the box
 *     has no live agent (the page unlocks its pending button)
 * Only the session's live page may submit (409 otherwise); `pendingText`
 * is the clicked button's pending text (a page opened mid-turn shows it).
 */
export async function POST(request: Request) {
  const denied = requireLoopback(request);
  if (denied) return denied;

  const body = await readJsonObject(request);
  if (body instanceof Response) return body;
  const { sessionId: rawSessionId, box: rawBox, action, form_data, request: reqText, text, pageId, pendingText, ...rest } = body;
  const sessionId = nonEmptyString(rawSessionId);
  if (!sessionId) return jsonError("Missing sessionId", 400);
  if (!defaultEngine.resolveSession(sessionId)) return jsonError(`Unknown session ${sessionId}`, 404);
  const notLive = rejectNotLivePage(sessionId, pageId);
  if (notLive) return notLive;
  let box: string;
  try {
    box = normalizeBox(rawBox);
  } catch (err) {
    return errorResponse(err, 400);
  }

  const payload = {
    action: action || "submit",
    ...(form_data && typeof form_data === "object" ? { form_data: form_data as Record<string, unknown> } : {}),
    ...(reqText ? { request: reqText } : {}),
    ...(text ? { text } : {}),
    ...rest,
  };

  let sent: ReturnType<typeof defaultEngine.submitSlideAction>;
  try {
    sent = defaultEngine.submitSlideAction(
      sessionId,
      box,
      payload,
      typeof pendingText === "string" ? pendingText.slice(0, 160) : undefined
    );
  } catch (err) {
    return errorResponse(err, err instanceof SteerError ? 409 : 500);
  }
  if (sent.mode === "ended") return jsonError(`Sub-agent "${box}" has ended`, 409);
  // Fire-and-forget so the HTTP response returns immediately.
  void sent.turn.catch(() => {});

  return NextResponse.json({
    status: "accepted",
    box,
    delivery: sent.mode,
    ...(sent.mode === "steered" ? { steered: true } : {}),
    data: payload,
  });
}
