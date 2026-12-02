/**
 * Agent Layer: Canvas Replay → Activity Reconstruction (live-canvas)
 *
 * Slimmed to ACTIVITY reconstruction only: the canvas state no longer
 * walks the transcript — bootstrap/refresh READS THE AGENT'S ENTRY FILE
 * FROM DISK (canvas-watcher owns the live path). What survives here is
 * `transcriptToActivities` (sdk-event-map) plus a cap so a long-lived
 * session doesn't replay an unbounded transcript into the overlay.
 *
 * Queued user messages (Claude Code's queue records, transcript-queue.ts)
 * are placed among the messages: a steer folded into a turn at its
 * delivery point, a message not taken yet at the end, marked waiting.
 */

import type { ActivityPayload } from "@/protocol";
import { QUEUED_STEER, transcriptToActivities, type QueuedSteerMarker, type SdkMessageLike } from "./sdk-event-map";
import type { TranscriptQueue } from "./transcript-queue";

export interface TranscriptMessage {
  type: "user" | "assistant" | "system";
  uuid?: string;
  session_id?: string;
  message?: unknown;
  parent_tool_use_id?: string | null;
  parent_agent_id?: string | null;
  /** The JSONL line's time (stamped by fetchTranscript); the card's time. */
  timestamp?: string;
}

/** Cap on reconstructed overlay activity (last N messages kept). */
export const REPLAY_ACTIVITY_CAP = 500;

export interface ActivityReconstruction {
  /** Rebuilt overlay Stream history (oldest → newest, capped). */
  activities: ActivityPayload[];
  /** True when the transcript contained at least one message. */
  sawTranscript: boolean;
}

export interface QueueContext {
  queue: TranscriptQueue;
  /**
   * The session's query is live: a message it has not taken yet can still
   * be delivered → shown waiting. No live query → it never will be: shown
   * as a plain message.
   */
  live: boolean;
  /** The live query's waiting steers (text → uuid): rebuilt cards keep their live ids. */
  waitingSteers?: Array<{ uuid: string; text: string }>;
}

/** The messages with the queued ones placed among them. */
export function withQueuedMessages(messages: TranscriptMessage[], ctx: QueueContext): Array<TranscriptMessage | QueuedSteerMarker> {
  const { queue } = ctx;
  if (queue.delivered.length === 0 && queue.pending.length === 0) return messages;
  const delivered = [...queue.delivered].sort((a, b) => a.line - b.line);
  const marker = (d: (typeof delivered)[number]): QueuedSteerMarker => ({
    type: QUEUED_STEER,
    text: d.text,
    timestamp: d.timestamp,
    uuid: d.commandUuid,
    waiting: false,
  });
  // getSessionMessages may itself return the queued_command attachment as
  // a user message: that message IS the delivered steer (shown once, as
  // the steer card, in its place).
  const sameAs = (m: TranscriptMessage) =>
    delivered.find(
      (d) =>
        (d.entryUuid !== undefined && d.entryUuid === m.uuid) ||
        (m.type === "user" && m.timestamp !== undefined && m.timestamp === d.timestamp && userText(m) === d.text.trim())
    );
  const used = new Set<(typeof delivered)[number]>();
  const out: Array<TranscriptMessage | QueuedSteerMarker> = [];
  let next = 0;
  for (const m of messages) {
    const line = m.uuid !== undefined ? queue.lineOf.get(m.uuid) : undefined;
    while (line !== undefined && next < delivered.length && delivered[next].line < line) {
      const d = delivered[next++];
      if (!used.has(d)) out.push(marker(d));
      used.add(d);
    }
    const self = sameAs(m);
    if (self) {
      if (!used.has(self)) out.push(marker(self));
      used.add(self);
      continue;
    }
    out.push(m);
  }
  for (const d of delivered) if (!used.has(d)) out.push(marker(d));
  const steers = [...(ctx.waitingSteers ?? [])];
  for (const p of queue.pending) {
    const at = steers.findIndex((s) => s.text === p.text);
    const uuid = at === -1 ? undefined : steers.splice(at, 1)[0].uuid;
    out.push({ type: QUEUED_STEER, text: p.text, timestamp: p.timestamp, uuid, waiting: ctx.live });
  }
  return out;
}

/** A user message's plain text (string or text blocks). */
function userText(m: TranscriptMessage): string | undefined {
  const c = (m.message as { content?: unknown } | undefined)?.content;
  if (typeof c === "string") return c.trim();
  if (!Array.isArray(c)) return undefined;
  return c
    .filter((b) => b?.type === "text" && typeof b.text === "string")
    .map((b) => b.text as string)
    .join("\n")
    .trim();
}

/** Rebuilds the overlay activity history from the SDK transcript. */
export function reconstructActivities(messages: TranscriptMessage[], queue?: QueueContext): ActivityReconstruction {
  const all = queue ? withQueuedMessages(messages, queue) : messages;
  const activities = transcriptToActivities(all.map((m) => m as unknown as SdkMessageLike));
  return {
    activities: activities.slice(-REPLAY_ACTIVITY_CAP),
    sawTranscript: messages.length > 0,
  };
}
