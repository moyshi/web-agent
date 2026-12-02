"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { ServerEvent } from "@/protocol";
import { pageId } from "./page-id";

/**
 * Owns the SSE connection for a session page: one EventSource against
 * /api/events?sessionId=…&pageId=…&lastEventId=…, connection status, and
 * automatic reconnect. Every parsed ServerEvent is handed to ONE callback;
 * the page routes it to the session/tree reducers and the canvas bridge.
 *
 * One live page per session: when another page is live the server answers
 * page.elsewhere, or later page.taken_over (it moved to another page). The
 * stream then stays closed (`away`) until moveHere() — a connect with
 * takeOver=1 and a fresh bootstrap.
 */

export type ConnectionStatus = "connecting" | "connected" | "disconnected";

/** Why this page is not the live page: another page has it / it moved away. */
export type AwayReason = "elsewhere" | "moved";

/** The wire event types — listeners are registered per type name. */
export const SERVER_EVENT_TYPES = [
  "session.bootstrap",
  "tree.snapshot",
  "activity.append",
  "session.status",
  "permission.request",
  "permission.resolved",
  "box.state",
  "canvas.run_js",
  "canvas.host_state",
  "session.background_tasks",
  "page.elsewhere",
  "page.taken_over",
] as const;

/**
 * Transient events are never in the server's replay buffer, so their id
 * must not become our Last-Event-ID (a reconnect from it would miss the
 * buffer and force a fresh bootstrap).
 */
export const TRANSIENT_EVENT_TYPES: ReadonlySet<string> = new Set([
  "canvas.run_js",
  "page.elsewhere",
  "page.taken_over",
]);

export interface UseSessionEventsOptions {
  sessionId: string;
  /** Called once per parsed envelope (after lastEventId is recorded). */
  onEvent: (envelope: ServerEvent) => void;
}

export interface SessionEvents {
  connectionStatus: ConnectionStatus;
  /** Set while another page is the session's live page. */
  away: AwayReason | null;
  /** "Move here": take the session from the other page. */
  moveHere: () => void;
}

const RECONNECT_DELAY_MS = 3000;

/**
 * The page's link to its session stream — one state, so "away" (another
 * page is live, the stream stays closed) can never be "connected" too.
 */
type Link = { kind: ConnectionStatus } | { kind: "away"; reason: AwayReason };

export function useSessionEvents({ sessionId, onEvent }: UseSessionEventsOptions): SessionEvents {
  const [link, setLink] = useState<Link>({ kind: "connecting" });
  const away: AwayReason | null = link.kind === "away" ? link.reason : null;
  const connectionStatus: ConnectionStatus = link.kind === "away" ? "disconnected" : link.kind;
  const setConnectionStatus = (status: ConnectionStatus) => setLink({ kind: status });
  // Bumped by moveHere(): a new connect cycle.
  const [generation, setGeneration] = useState(0);
  const onEventRef = useRef(onEvent);
  const lastEventIdRef = useRef<string>("");
  const takeOverRef = useRef(false);

  useEffect(() => {
    onEventRef.current = onEvent;
  });

  useEffect(() => {
    if (away) return;
    let active = true;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let es: EventSource | null = null;

    function stopAway(reason: AwayReason) {
      active = false;
      es?.close();
      setLink({ kind: "away", reason });
    }

    function connectSSE() {
      setConnectionStatus("connecting");
      const url = new URL("/api/events", window.location.origin);
      url.searchParams.set("sessionId", sessionId);
      url.searchParams.set("pageId", pageId());
      if (takeOverRef.current) url.searchParams.set("takeOver", "1");
      if (lastEventIdRef.current) {
        url.searchParams.set("lastEventId", lastEventIdRef.current);
      }

      es = new EventSource(url.toString());

      es.onopen = () => {
        if (!active) return;
        setConnectionStatus("connected");
      };

      es.onerror = () => {
        if (!active) return;
        setConnectionStatus("disconnected");
        es?.close();
        reconnectTimer = setTimeout(() => {
          if (active) connectSSE();
        }, RECONNECT_DELAY_MS);
      };

      for (const type of SERVER_EVENT_TYPES) {
        es.addEventListener(type, (e: MessageEvent) => {
          if (!active) return;
          try {
            const envelope: ServerEvent = JSON.parse(e.data);
            if (envelope.eventId && !TRANSIENT_EVENT_TYPES.has(type)) {
              lastEventIdRef.current = envelope.eventId;
            }
            // Live again (the take-over went through): later reconnects ask normally.
            if (type === "session.bootstrap") takeOverRef.current = false;
            onEventRef.current(envelope);
            if (type === "page.elsewhere") stopAway("elsewhere");
            else if (type === "page.taken_over") stopAway("moved");
          } catch (err) {
            console.error(`Failed to parse ${type}:`, err);
          }
        });
      }
    }

    connectSSE();

    return () => {
      active = false;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      es?.close();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, away, generation]);

  const moveHere = useCallback(() => {
    takeOverRef.current = true;
    lastEventIdRef.current = ""; // fresh bootstrap: the server's current state
    setLink({ kind: "connecting" });
    setGeneration((g) => g + 1);
  }, []);

  return { connectionStatus, away, moveHere };
}
