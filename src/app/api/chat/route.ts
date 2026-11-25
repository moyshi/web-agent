import { NextResponse } from "next/server";
import { defaultEngine } from "@/agent/engine";
import { SteerError } from "@/agent/sdk-runner";
import { validateLoopbackRequest } from "@/transport/loopback-auth";
import { normalizeBox } from "@/agent/box-names";

export const dynamic = "force-dynamic";

/**
 * The Activity panel's per-agent message box. `box` omitted / "main" → the
 * main agent; a box name → that sub-agent. No streaming response — the turn
 * is visible via SSE in the activity panel.
 */
export async function POST(request: Request) {
  const check = validateLoopbackRequest(request);
  if (!check.authenticated) {
    return NextResponse.json({ error: check.reason }, { status: 403 });
  }

  let body: { sessionId?: string; message?: string; text?: string; box?: string } = {};
  try {
    body = await request.json();
  } catch {
    body = {};
  }

  const sessionId = body.sessionId;
  const text = String(body.message ?? body.text ?? "").trim();
  if (!sessionId) {
    return NextResponse.json({ error: "Missing sessionId" }, { status: 400 });
  }
  if (!text) {
    return NextResponse.json({ error: "Missing message" }, { status: 400 });
  }
  if (!defaultEngine.resolveSession(sessionId)) {
    return NextResponse.json({ error: `Unknown session ${sessionId}` }, { status: 404 });
  }
  let box: string;
  try {
    box = normalizeBox(body.box);
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : String(err) }, { status: 400 });
  }

  // Busy agent → the text steers the running turn (D5); idle → new turn.
  // A steer that cannot be delivered is an error, never a queue.
  let sent: ReturnType<typeof defaultEngine.sendAgentMessage>;
  try {
    sent = defaultEngine.sendAgentMessage(sessionId, box, text);
  } catch (err) {
    const status = err instanceof SteerError ? 409 : 500;
    return NextResponse.json({ error: err instanceof Error ? err.message : String(err) }, { status });
  }
  if (sent.mode === "ended") {
    return NextResponse.json({ error: `Sub-agent "${box}" has ended` }, { status: 409 });
  }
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
