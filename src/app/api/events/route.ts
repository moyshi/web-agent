import { NextRequest } from "next/server";
import { requireLoopback } from "@/transport/loopback-auth";
import { createEventStream } from "@/transport/events-stream";
import { getSessionReplayBuffer } from "@/transport/replay-buffer";
import { defaultEngine } from "@/agent/engine";
import { NotFoundError } from "@/shared/errors";
import type { ServerEvent } from "@/protocol";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const denied = requireLoopback(request);
  if (denied) return denied;

  const { searchParams } = new URL(request.url);
  const sessionId = searchParams.get("sessionId");
  if (!sessionId) {
    return new Response("Missing sessionId", { status: 400 });
  }

  // Only real sessions: one we created, or one with an SDK transcript.
  // Unknown ids are an error — never a made-up session.
  let session;
  try {
    session = await defaultEngine.openSession(sessionId);
  } catch (err) {
    if (err instanceof NotFoundError) {
      return new Response(err.message, { status: 404 });
    }
    throw err;
  }

  // One live page per session (agent/live-page.ts). A page that may not
  // connect gets one page.elsewhere event (the last canvas, for the dimmed
  // view) and the stream ends; `takeOver=1` is its "Move here".
  const pageId = searchParams.get("pageId");
  if (!pageId) {
    return new Response("Missing pageId", { status: 400 });
  }
  const canonical = defaultEngine.canonical(sessionId);
  const takeOver = searchParams.get("takeOver") === "1";
  if (!takeOver && !defaultEngine.pages.canConnect(canonical, pageId)) {
    const refused = createEventStream(request, [defaultEngine.createPageElsewhereEnvelope(sessionId)]);
    refused.close();
    return sseResponse(refused.stream);
  }

  const lastEventId = request.headers.get("last-event-id") || searchParams.get("lastEventId") || "";

  /**
   * The ACTIVITY history of a session that has an SDK transcript is rebuilt
   * from it only when the in-memory log is out of date (server restart, or
   * the CLI changed the transcript — Engine.activityHistoryIsCurrent). A
   * session minted here that never ran (started === false) has none yet.
   *
   * Canvas first: the bootstrap goes out NOW with the log as it is, so the
   * canvas renders without waiting for the transcript; when a rebuild was
   * needed, a second bootstrap with the full history follows. The canvas
   * iframe is keyed by tree revision and an unchanged canvas keeps its
   * revision (Engine.readCanvasTree), so the second one does not reload it.
   * Mid-turn the transcript is always newer than the stamp, so a reconnect
   * of a live page (dropped connection) takes this path.
   * Canvas state is not replayed from the transcript — the live canvas
   * reads the agent's entry file from disk (canvas-watcher / readCanvasTree).
   */
  const needsRebuild = session.started !== false && !(await defaultEngine.activityHistoryIsCurrent(sessionId));

  // Reconnect: the missed events, or (gap past the buffer) a fresh
  // bootstrap. New connection: the bootstrap.
  const missed = lastEventId ? getSessionReplayBuffer(canonical).getEventsSince(lastEventId) : null;
  const initialEvents: ServerEvent[] = missed ?? [defaultEngine.createBootstrapEnvelope(sessionId)];

  let unsubscribe: (() => void) | undefined;
  let release: ((gone: boolean) => void) | undefined;

  const sse = createEventStream(request, initialEvents, (clientGone) => {
    unsubscribe?.();
    unsubscribe = undefined;
    // clientGone = the page went away (tab closed, reload); else a
    // server-side close / dropped connection the same page reconnects from.
    release?.(clientGone);
  });

  // This page is now the live page; another page's stream is taken over.
  release = defaultEngine.pages.connect(canonical, pageId, () => {
    sse.sendEvent(defaultEngine.createTakenOverEnvelope(sessionId));
    sse.close();
  });
  if (sse.isClosed()) {
    // Aborted before it started (e.g. while the history check above was
    // awaited): onClose already ran, so nothing may subscribe now.
    release(true);
    return sseResponse(sse.stream);
  }

  // Subscribe to subsequent session events
  unsubscribe = defaultEngine.subscribe(sessionId, (event) => {
    sse.sendEvent(event);
  });

  if (needsRebuild) {
    void defaultEngine
      .loadActivityHistory(sessionId)
      .then(() => {
        if (!sse.isClosed()) sse.sendEvent(defaultEngine.createBootstrapEnvelope(sessionId));
      })
      .catch((err) => console.warn("[events] transcript reconstruction failed", err));
  }

  return sseResponse(sse.stream);
}

function sseResponse(stream: ReadableStream<Uint8Array>): Response {
  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
