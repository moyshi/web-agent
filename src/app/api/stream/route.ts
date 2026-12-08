import { NextRequest } from "next/server";
import { requireLoopback } from "@/transport/loopback-auth";
import { createSseStream } from "@/transport/events-stream";
import { defaultStreamHub } from "@/transport/stream-hub";

export const dynamic = "force-dynamic";

/**
 * GET /api/stream?client=<id> — the browser's ONE event stream, shared by
 * all its tabs (transport/stream-hub.ts). It carries nothing until a tab
 * subscribes a topic (POST /api/stream/subscribe); heartbeats keep it open.
 */
export async function GET(request: NextRequest) {
  const denied = requireLoopback(request);
  if (denied) return denied;

  const client = new URL(request.url).searchParams.get("client");
  if (!client) return new Response("Missing client", { status: 400 });

  let detach: ((gone: boolean) => void) | undefined;
  const sse = createSseStream(request, (clientGone) => {
    detach?.(clientGone);
    detach = undefined;
  });
  // First byte now: the browser sees the stream open, then subscribes.
  sse.sendRaw(": open\n\n");
  if (!sse.isClosed()) detach = defaultStreamHub.attach(client, sse);

  return new Response(sse.stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
