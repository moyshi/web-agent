/**
 * Transport Layer: subscribing a tab's topic on its browser's shared stream
 * (stream-hub.ts). Topics: "sidebar" (the session list) and
 * "session:<sessionId>" (one session for one page). Each topic's first
 * events are what a stream of its own sends on connect (session-feed.ts).
 */

import { openSidebarFeed, prepareSessionFeed } from "@/transport/session-feed";
import type { StreamHub } from "@/transport/stream-hub";
import { SESSION_TOPIC_PREFIX, SIDEBAR_TOPIC } from "@/lib/stream-router";

export interface SubscribeRequest {
  client: string;
  topic: string;
  pageId: string;
  on: boolean;
  /** Session topics: "Move here". */
  takeOver?: boolean;
  /** Session topics: resume after this event (replay buffer) instead of a bootstrap. */
  lastEventId?: string;
}

export type SubscribeResult = { ok: true } | { ok: false; status: number; error: string };

const unknownClient: SubscribeResult = { ok: false, status: 404, error: "Unknown stream client" };

export async function subscribeTopic(hub: StreamHub, req: SubscribeRequest): Promise<SubscribeResult> {
  const { client, topic, pageId } = req;
  if (!req.on) {
    hub.unsubscribe(client, topic, pageId);
    return { ok: true };
  }
  if (!hub.has(client)) return unknownClient;

  if (topic === SIDEBAR_TOPIC) {
    const ok = hub.subscribe(client, topic, pageId, (sink) => {
      const stop = openSidebarFeed({
        send: (event) => void sink.send("list", event),
        end: () => sink.end("retry"),
        isClosed: sink.isClosed,
      });
      return () => stop();
    });
    return ok ? { ok: true } : unknownClient;
  }

  if (topic.startsWith(SESSION_TOPIC_PREFIX)) {
    const feed = await prepareSessionFeed({
      sessionId: topic.slice(SESSION_TOPIC_PREFIX.length),
      pageId,
      takeOver: req.takeOver === true,
      lastEventId: req.lastEventId ?? "",
    });
    if (feed.kind === "error") return { ok: false, status: feed.status, error: feed.message };
    const ok = hub.subscribe(client, topic, pageId, (sink) => {
      if (feed.kind === "elsewhere") {
        sink.send(feed.event.type, feed.event);
        sink.end("stop");
        return () => {};
      }
      for (const event of feed.initialEvents) sink.send(event.type, event);
      return feed.start({
        send: (event) => void sink.send(event.type, event),
        end: () => sink.end("stop"),
        isClosed: sink.isClosed,
      });
    });
    return ok ? { ok: true } : unknownClient;
  }

  return { ok: false, status: 400, error: `Unknown topic ${topic}` };
}
