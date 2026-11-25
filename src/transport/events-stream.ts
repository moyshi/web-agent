/**
 * Transport Layer: Robust Server-Sent Events (SSE) Stream
 * 
 * Guarantees:
 * - Single idempotent closeOnce function
 * - Timers (heartbeat at 15s, lifetime at 55s) cleared immediately on disconnect/abort
 * - Reader cancellation handling without enqueuing after closure
 * - Close/enqueue races caught and handled gracefully
 */

import { PROTOCOL_LIMITS } from "@/shared/limits";
import type { ServerEvent } from "@/protocol";

const encoder = new TextEncoder();

export interface SSEConnection {
  stream: ReadableStream<Uint8Array>;
  sendEvent: (event: ServerEvent) => boolean;
  close: () => void;
  isClosed: () => boolean;
}

export function formatSSEMessage(event: ServerEvent): string {
  const data = JSON.stringify(event);
  return `id: ${event.eventId}\nevent: ${event.type}\ndata: ${data}\n\n`;
}

export function formatSSEHeartbeat(): string {
  const now = new Date().toISOString();
  return `: heartbeat ${now}\n\n`;
}

/** A named SSE message without an event id (app-wide streams that carry no replay). */
export function formatSSEData(eventName: string, data: unknown): string {
  return `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
}

export interface RawSSEConnection {
  stream: ReadableStream<Uint8Array>;
  sendRaw: (text: string) => boolean;
  close: () => void;
  isClosed: () => boolean;
}

/** Same lifecycle as createEventStream (heartbeat, lifetime, abort), raw text out. */
export function createSseStream(request: Request, onClose?: () => void): RawSSEConnection {
  const conn = createEventStream(request, [], onClose);
  return { stream: conn.stream, sendRaw: conn.sendRaw, close: conn.close, isClosed: conn.isClosed };
}

export function createEventStream(
  request: Request,
  initialEvents: ServerEvent[] = [],
  /** `clientGone` = the client went away (aborted / cancelled), not a server-side close. */
  onClose?: (clientGone: boolean) => void
): SSEConnection & { sendRaw: (text: string) => boolean } {
  let closed = false;
  let heartbeatTimer: NodeJS.Timeout | undefined;
  let lifetimeTimer: NodeJS.Timeout | undefined;
  let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;

  const closeOnce = (clientGone = false) => {
    if (closed) return;
    closed = true;

    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = undefined;
    }
    if (lifetimeTimer) {
      clearTimeout(lifetimeTimer);
      lifetimeTimer = undefined;
    }

    if (streamController) {
      try {
        streamController.close();
      } catch {
        // Already closed or controller in error state; gracefully ignore race
      }
      streamController = null;
    }

    if (onClose) {
      try {
        onClose(clientGone);
      } catch {
        // Ignore errors in close callback
      }
    }
  };

  const enqueueSafe = (text: string): boolean => {
    if (closed || !streamController) return false;
    try {
      streamController.enqueue(encoder.encode(text));
      return true;
    } catch {
      closeOnce(true); // the client is gone
      return false;
    }
  };

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller;

      // Abort signal listener
      if (request.signal) {
        if (request.signal.aborted) {
          closeOnce(true);
          return;
        }
        request.signal.addEventListener("abort", () => closeOnce(true), { once: true });
      }

      // Heartbeat timer (15s)
      heartbeatTimer = setInterval(() => {
        enqueueSafe(formatSSEHeartbeat());
      }, PROTOCOL_LIMITS.SSE_HEARTBEAT_INTERVAL_MS);

      // Lifetime timer (55s) to force clean reconnection
      lifetimeTimer = setTimeout(() => {
        closeOnce();
      }, PROTOCOL_LIMITS.SSE_LIFETIME_TIMEOUT_MS);

      // Send initial events
      for (const ev of initialEvents) {
        const sent = enqueueSafe(formatSSEMessage(ev));
        if (!sent) break;
      }
    },
    cancel() {
      closeOnce(true);
    },
  });

  return {
    stream,
    sendEvent: (event: ServerEvent) => {
      return enqueueSafe(formatSSEMessage(event));
    },
    sendRaw: (text: string) => enqueueSafe(text),
    close: () => {
      closeOnce();
    },
    isClosed: () => closed,
  };
}
