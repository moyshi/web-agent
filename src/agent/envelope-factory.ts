/**
 * Agent Layer: Envelope Factory — the ONLY envelope builder.
 *
 * Owns the per-session monotonic event counter (moved here from the retired
 * adapter): eventId is "<sessionId>-<n>", the SSE replay/dedupe key. Every
 * server event the engine, dispatcher, watcher, or broker emits is framed
 * here — nothing else in src/ may hand-roll an Envelope.
 */

import { PROTOCOL_VERSION } from "@/protocol";
import type { ServerEvent } from "@/protocol";

/** The wire event type names (7 — canvas.patch is gone). */
export type ServerEventType = ServerEvent["type"];
/** The exact ServerEvent member for one type name. */
export type ServerEventOf<T extends ServerEventType> = Extract<ServerEvent, { type: T }>;

export class EnvelopeFactory {
  /** Per-session monotonic counter — "<sessionId>-<n>". */
  private counters = new Map<string, number>();

  public nextEventId(sessionId: string): string {
    const n = (this.counters.get(sessionId) ?? 0) + 1;
    this.counters.set(sessionId, n);
    return `${sessionId}-${n}`;
  }

  /**
   * Frames one server event. Typed against the ServerEvent union, so the
   * payload must match its event type exactly. `extra` = treeRevision/agentId.
   */
  public build<T extends ServerEventType>(
    sessionId: string,
    nativeSessionId: string,
    type: T,
    payload: ServerEventOf<T>["payload"],
    extra?: { treeRevision?: number; agentId?: string }
  ): ServerEventOf<T> {
    return {
      protocol: PROTOCOL_VERSION,
      eventId: this.nextEventId(sessionId),
      nativeSessionId,
      emittedAt: new Date().toISOString(),
      ...(extra?.treeRevision !== undefined ? { treeRevision: extra.treeRevision } : {}),
      ...(extra?.agentId !== undefined ? { agentId: extra.agentId } : {}),
      type,
      payload,
    } as ServerEventOf<T>;
  }
}