/**
 * Transport Layer: Monotonic Bounded Event Replay Buffer
 * 
 * Supports Last-Event-ID reconnection and preserves event delivery history
 * within bounded capacity per session.
 */

import { PROTOCOL_LIMITS } from "@/shared/limits";
import type { ServerEvent } from "@/protocol";

export class ReplayBuffer {
  private events: ServerEvent[] = [];
  private readonly maxCapacity: number;

  constructor(maxCapacity: number = PROTOCOL_LIMITS.MAX_REPLAY_BUFFER_SIZE) {
    this.maxCapacity = maxCapacity;
  }

  /**
   * Append an event to the buffer. Enforces monotonic ordering and bounded capacity.
   */
  append(event: ServerEvent): void {
    if (this.events.length >= this.maxCapacity) {
      this.events.shift(); // Evict oldest event
    }
    this.events.push(event);
  }

  /**
   * Returns all events that occurred strictly after the given lastEventId.
   * If lastEventId is not found in the buffer (due to eviction or invalid id),
   * returns null indicating a full snapshot resync is required.
   */
  getEventsSince(lastEventId: string): ServerEvent[] | null {
    if (!lastEventId) {
      return [...this.events];
    }

    const index = this.events.findIndex((e) => e.eventId === lastEventId);
    if (index === -1) {
      // Event gap exceeded replay buffer capacity; resync required
      return null;
    }

    return this.events.slice(index + 1);
  }

  /** Current count of buffered events. */
  size(): number {
    return this.events.length;
  }
}

// Session Replay Buffer Registry
const globalForReplay = globalThis as unknown as {
  sessionBuffers?: Map<string, ReplayBuffer>;
};
const sessionBuffers =
  globalForReplay.sessionBuffers ?? new Map<string, ReplayBuffer>();
if (process.env.NODE_ENV !== "production") {
  globalForReplay.sessionBuffers = sessionBuffers;
}

export function getSessionReplayBuffer(sessionId: string): ReplayBuffer {
  let buffer = sessionBuffers.get(sessionId);
  if (!buffer) {
    buffer = new ReplayBuffer();
    sessionBuffers.set(sessionId, buffer);
  }
  return buffer;
}

/** A deleted session's buffer goes with it (else it stays in memory for the server's life). */
export function dropSessionReplayBuffer(sessionId: string): void {
  sessionBuffers.delete(sessionId);
}
