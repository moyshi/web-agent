"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { ServerEvent } from "@/protocol";
import { subscribeStream } from "@/lib/stream-client";
import { SESSION_TOPIC_PREFIX, TRANSIENT_EVENT_TYPES } from "@/lib/stream-router";
import { pageId } from "./page-id";

export { TRANSIENT_EVENT_TYPES };

/**
 * A session page's events: the topic session:<id> for this page on the
 * browser's shared stream (lib/stream-client.ts — reconnect and resume
 * from the last event id happen there), plus its connection status. Every
 * ServerEvent is handed to ONE callback; the page routes it to the
 * session/tree reducers and the canvas bridge.
 *
 * One live page per session: when another page is live the server answers
 * page.elsewhere, or later page.taken_over (it moved to another page). The
 * subscription then stays off (`away`) until moveHere() — a subscribe with
 * takeOver and a fresh bootstrap.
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

/**
 * The page's link to its session topic — one state, so "away" (another
 * page is live, the subscription stays off) can never be "connected" too.
 */
type Link = { kind: ConnectionStatus } | { kind: "away"; reason: AwayReason };

const KNOWN_TYPES: ReadonlySet<string> = new Set(SERVER_EVENT_TYPES);

export function useSessionEvents({ sessionId, onEvent }: UseSessionEventsOptions): SessionEvents {
  const [link, setLink] = useState<Link>({ kind: "connecting" });
  const away: AwayReason | null = link.kind === "away" ? link.reason : null;
  const connectionStatus: ConnectionStatus = link.kind === "away" ? "disconnected" : link.kind;
  // Bumped by moveHere(): a new subscribe.
  const [generation, setGeneration] = useState(0);
  const onEventRef = useRef(onEvent);
  const takeOverRef = useRef(false);

  useEffect(() => {
    onEventRef.current = onEvent;
  });

  useEffect(() => {
    if (away) return;
    let active = true;
    setLink({ kind: "connecting" });
    const unsubscribe = subscribeStream(
      { topic: SESSION_TOPIC_PREFIX + sessionId, pageId: pageId(), takeOver: takeOverRef.current || undefined },
      {
        onStatus: (status) => {
          if (active) setLink({ kind: status });
        },
        onEvent: (type, data) => {
          if (!active || !KNOWN_TYPES.has(type)) return;
          // Live again (the take-over went through): later subscribes ask normally.
          if (type === "session.bootstrap") takeOverRef.current = false;
          onEventRef.current(data as ServerEvent);
          if (type === "page.elsewhere" || type === "page.taken_over") {
            active = false;
            setLink({ kind: "away", reason: type === "page.elsewhere" ? "elsewhere" : "moved" });
          }
        },
      }
    );
    return () => {
      active = false;
      unsubscribe();
    };
  }, [sessionId, away, generation]);

  const moveHere = useCallback(() => {
    takeOverRef.current = true; // and a fresh bootstrap: the server's current state
    setLink({ kind: "connecting" });
    setGeneration((g) => g + 1);
  }, []);

  return { connectionStatus, away, moveHere };
}