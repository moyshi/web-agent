import { NextResponse } from "next/server";
import { defaultEngine } from "@/agent/engine";
import { appendInputHistory, readInputHistory } from "@/agent/input-history-store";
import { requireLoopback } from "@/transport/loopback-auth";
import { errorResponse, jsonError, readJsonObject } from "@/transport/route-helpers";

export const dynamic = "force-dynamic";

/** At most this many texts per POST (one send carries a few fields). */
const MAX_TEXTS_PER_POST = 20;

/**
 * The session's text-box history (↑/↓ in canvas reply fields, the welcome
 * box and the Activity composers): one list per session, oldest first,
 * saved in `.claude/web-agent/canvas/<sessionId>/history.json`.
 *
 *   GET  /api/sessions/<sessionId>/history            → { entries }
 *   POST /api/sessions/<sessionId>/history {texts[]}  → { entries }
 *        (or {text}) records sent texts: trimmed, empty skipped, the
 *        newest not repeated, last 100 kept.
 *
 * Errors are `{ error }`: 400 (bad body), 404 (unknown session).
 * Called by the app and from canvas iframes (same origin).
 */
export async function GET(request: Request, { params }: { params: Promise<{ sessionId: string }> }) {
  const denied = requireLoopback(request);
  if (denied) return denied;
  const { sessionId } = await params;
  const session = defaultEngine.resolveSession(sessionId);
  if (!session) return jsonError(`Unknown session ${sessionId}`, 404);
  return NextResponse.json(
    { entries: readInputHistory(session.workspacePath, session.sessionId) },
    { headers: { "Cache-Control": "no-store" } }
  );
}

export async function POST(request: Request, { params }: { params: Promise<{ sessionId: string }> }) {
  const denied = requireLoopback(request);
  if (denied) return denied;
  const { sessionId } = await params;
  const session = defaultEngine.resolveSession(sessionId);
  if (!session) return jsonError(`Unknown session ${sessionId}`, 404);

  const body = await readJsonObject(request);
  if (body instanceof Response) return body;
  const texts = Array.isArray(body.texts) ? body.texts : typeof body.text === "string" ? [body.text] : null;
  if (!texts || texts.length > MAX_TEXTS_PER_POST || texts.some((t) => typeof t !== "string")) {
    return jsonError(`Expected { texts: string[] } (at most ${MAX_TEXTS_PER_POST}) or { text: string }`, 400);
  }
  try {
    return NextResponse.json({ entries: await appendInputHistory(session.workspacePath, session.sessionId, texts) });
  } catch (err) {
    return errorResponse(err);
  }
}
