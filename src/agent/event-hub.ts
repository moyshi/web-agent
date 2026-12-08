/**
 * Agent Layer: Event Hub + Activity Log
 *
 * EventHub — per-session SSE fan-out. `publish` appends to the transport
 * replay buffer (Last-Event-ID reconnects) and delivers to the session's
 * live subscribers.
 *
 * ActivityLog — per-session ring of activity payloads (capped ~200),
 * upserted by activityId so streaming SDK deltas merge into one card.
 * `recentActivity` for session.bootstrap reads straight off it.
 */

import type { ActivityPayload, ServerEvent } from "@/protocol";
import { getSessionReplayBuffer } from "@/transport/replay-buffer";

const ACTIVITY_RING_CAP = 200;

export class EventHub {
  private listeners = new Map<string, Set<(event: ServerEvent) => void>>();

  /** Registers an SSE listener for a session (ids are stable — no aliasing). */
  public subscribe(sessionId: string, listener: (event: ServerEvent) => void): () => void {
    let set = this.listeners.get(sessionId);
    if (!set) {
      set = new Set();
      this.listeners.set(sessionId, set);
    }
    const own = set;
    own.add(listener);
    return () => {
      own.delete(listener);
      // Only this set: a second call after the session re-subscribed must not drop the new one.
      if (own.size === 0 && this.listeners.get(sessionId) === own) this.listeners.delete(sessionId);
    };
  }

  /** Replays into the session's buffer and fans out to its subscribers. */
  public publish(sessionId: string, envelope: ServerEvent): void {
    getSessionReplayBuffer(sessionId).append(envelope);
    this.publishTransient(sessionId, envelope);
  }

  /**
   * Live subscribers only — NOT stored for Last-Event-ID replay (run_js:
   * a reconnecting page must never re-run it).
   */
  public publishTransient(sessionId: string, envelope: ServerEvent): void {
    for (const listener of this.listeners.get(sessionId) ?? []) {
      try {
        listener(envelope);
      } catch {
        // Ignore failed client emission
      }
    }
  }

  /** Open SSE connections of a session (its live page: 0 or 1). */
  public subscriberCount(sessionId: string): number {
    return this.listeners.get(sessionId)?.size ?? 0;
  }
}

/**
 * A transcript rebuild only knows the MAIN agent: box agents run without a
 * transcript (persistSession: false), so their cards exist only in the live
 * log. Returns the rebuilt list with the live log's box cards merged back in
 * by timestamp (stable: on a tie the rebuilt card comes first).
 */
export function keepBoxActivities(rebuilt: ActivityPayload[], live: ActivityPayload[]): ActivityPayload[] {
  const boxCards = live.filter((a) => a.box);
  if (boxCards.length === 0) return rebuilt;
  const merged: ActivityPayload[] = [];
  let i = 0;
  for (const card of boxCards) {
    while (i < rebuilt.length && rebuilt[i].timestamp <= card.timestamp) merged.push(rebuilt[i++]);
    merged.push(card);
  }
  while (i < rebuilt.length) merged.push(rebuilt[i++]);
  return merged;
}

export class ActivityLog {
  private logs = new Map<string, ActivityPayload[]>();

  /** Upserts by activityId (order preserved); unknown ids append. */
  public upsert(sessionId: string, incoming: ActivityPayload): void {
    const acts = this.ensure(sessionId);
    const idx = incoming.activityId
      ? acts.findIndex((a) => a.activityId === incoming.activityId)
      : -1;
    if (idx >= 0) {
      acts[idx] = { ...acts[idx], ...incoming };
    } else {
      acts.push(incoming);
    }
    if (acts.length > ACTIVITY_RING_CAP) {
      acts.splice(0, acts.length - ACTIVITY_RING_CAP);
    }
  }

  /** Replaces the whole ring (transcript reconstruction on session open). */
  public replaceAll(sessionId: string, activities: ActivityPayload[]): void {
    const capped = activities.slice(-ACTIVITY_RING_CAP);
    this.logs.set(sessionId, capped);
  }

  public list(sessionId: string): ActivityPayload[] {
    return [...(this.logs.get(sessionId) ?? [])];
  }

  public clear(sessionId: string): void {
    this.logs.delete(sessionId);
  }

  private ensure(sessionId: string): ActivityPayload[] {
    let acts = this.logs.get(sessionId);
    if (!acts) {
      acts = [];
      this.logs.set(sessionId, acts);
    }
    return acts;
  }
}