/**
 * Test helper: one page subscribed to a session on the shared stream path
 * the browser uses (transport/stream-hub.ts + stream-topics.ts subscribeTopic,
 * i.e. POST /api/stream/subscribe on GET /api/stream). Each page gets its own
 * stream client, as each tab's SharedWorker-less router would.
 */

import { expect, vi } from "vitest";
import { StreamHub, type StopFeed, type StreamFrame } from "@/transport/stream-hub";
import { subscribeTopic, type SubscribeResult } from "@/transport/stream-topics";

export interface TopicFrame {
  event: string;
  data: any;
}

let nextClient = 0;

export interface SessionTopic {
  result: SubscribeResult;
  frames: TopicFrame[];
  ended: () => boolean;
  waitFor: (event: string) => Promise<TopicFrame>;
  waitEnded: () => Promise<void>;
  /** The page went away (tab closed / reload): its stream closes. */
  close: () => void;
}

export async function openSessionTopic(
  hub: StreamHub,
  sessionId: string,
  pageId: string,
  opts: { takeOver?: boolean; lastEventId?: string; beforeSubscribe?: (closeStream: StopFeed) => void } = {}
): Promise<SessionTopic> {
  const client = `test-client-${nextClient++}`;
  const frames: TopicFrame[] = [];
  let ended = false;
  const closeStream = hub.attach(client, {
    sendRaw: (text) => {
      if (ended) return false;
      const frame = JSON.parse(text.replace(/^data: /, "")) as StreamFrame;
      if (frame.end) ended = true;
      else frames.push({ event: frame.type ?? "", data: frame.data });
      return true;
    },
  });
  const pending = subscribeTopic(hub, {
    client,
    topic: `session:${sessionId}`,
    pageId,
    on: true,
    takeOver: opts.takeOver,
    lastEventId: opts.lastEventId,
  });
  opts.beforeSubscribe?.(closeStream);
  const result = await pending;
  return {
    result,
    frames,
    ended: () => ended,
    async waitFor(event) {
      await vi.waitFor(() => expect(frames.some((f) => f.event === event)).toBe(true), { timeout: 2000 });
      return frames.find((f) => f.event === event)!;
    },
    async waitEnded() {
      await vi.waitFor(() => expect(ended).toBe(true), { timeout: 2000 });
    },
    close() {
      ended = true;
      closeStream(true);
    },
  };
}
