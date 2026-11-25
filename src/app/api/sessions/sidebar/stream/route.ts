import { NextRequest } from "next/server";
import { defaultEngine } from "@/agent/engine";
import { validateLoopbackRequest } from "@/transport/loopback-auth";
import { createSseStream, formatSSEData } from "@/transport/events-stream";
import type { SessionListStreamEvent } from "@/agent/session-list";

export const dynamic = "force-dynamic";

/**
 * The app-wide session-list stream (one per open page, not per session).
 * It is the sidebar's ONLY data source: `list` events carry
 *  1. `snapshot` — the whole list, from the in-memory session index (built
 *     once, in the background); or `failed` when the index could not be
 *     built — the stream then closes and the browser reconnects (a retry);
 *  2. then live changes: status flips, upserted rows, removed rows.
 * Subscribing and taking the snapshot happen in the same tick, so no
 * change can fall between them. Every reconnect gets a fresh snapshot.
 */
export async function GET(request: NextRequest) {
  const check = validateLoopbackRequest(request);
  if (!check.authenticated) {
    return new Response(`Authentication failed: ${check.reason}`, { status: 403 });
  }

  let unsubscribe: (() => void) | undefined;
  const sse = createSseStream(request, () => {
    unsubscribe?.();
    unsubscribe = undefined;
  });
  const send = (event: SessionListStreamEvent) => sse.sendRaw(formatSSEData("list", event));
  // First byte now, so the browser sees the stream open before the list is ready.
  sse.sendRaw(": open\n\n");

  defaultEngine.startSessionIndex();
  void defaultEngine.sessionIndex.ready().then(
    () => {
      if (sse.isClosed()) return;
      unsubscribe = defaultEngine.sessionList.subscribe(send);
      send({ kind: "snapshot", sessions: defaultEngine.sessionIndex.snapshot() });
    },
    (err) => {
      if (sse.isClosed()) return;
      send({ kind: "failed", error: err instanceof Error ? err.message : String(err) });
      sse.close();
    }
  );

  return new Response(sse.stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
