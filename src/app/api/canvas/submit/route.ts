import { NextResponse } from "next/server";
import { defaultEngine } from "@/agent/engine";
import { SteerError } from "@/agent/sdk-runner";
import { requireLoopback } from "@/transport/loopback-auth";
import { normalizeBox } from "@/agent/box-names";
import { rejectNotLivePage } from "@/transport/live-page-guard";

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
 *     (steer / next turn), NEVER a main-agent prompt; "ended" when the box
 *     has no live agent
 * Only the session's live page may submit (409 otherwise); `pendingText`
 * is the clicked button's pending text (a page opened mid-turn shows it).
 */
export async function POST(request: Request) {
  const denied = requireLoopback(request);
  if (denied) return denied;

  try {
    const body = await request.json();
    const { sessionId, box: rawBox, action, form_data, request: reqText, text, pageId, pendingText, ...rest } = body;
    if (!sessionId) {
      return NextResponse.json({ error: "Missing sessionId" }, { status: 400 });
    }
    if (!defaultEngine.resolveSession(String(sessionId))) {
      return NextResponse.json({ error: `Unknown session ${sessionId}` }, { status: 404 });
    }
    const notLive = rejectNotLivePage(String(sessionId), pageId);
    if (notLive) return notLive;
    let box: string;
    try {
      box = normalizeBox(rawBox);
    } catch (err: any) {
      return NextResponse.json({ error: err.message }, { status: 400 });
    }

    const payload = {
      action: action || "submit",
      ...(form_data ? { form_data } : {}),
      ...(reqText ? { request: reqText } : {}),
      ...(text ? { text } : {}),
      ...rest,
    };

    const sent = defaultEngine.submitSlideAction(
      sessionId,
      box,
      payload,
      typeof pendingText === "string" ? pendingText.slice(0, 160) : undefined
    );
    // Fire-and-forget so the HTTP response returns immediately.
    void sent.turn.catch(() => {});

    return NextResponse.json({
      status: "accepted",
      box,
      delivery: sent.mode,
      ...(sent.mode === "steered" ? { steered: true } : {}),
      data: payload,
    });
  } catch (err: any) {
    return NextResponse.json(
      { error: err.message || String(err) },
      { status: err instanceof SteerError ? 409 : 500 }
    );
  }
}
