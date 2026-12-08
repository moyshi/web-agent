/**
 * Transport Layer: what a page receives for a session and for the sidebar,
 * independent of the pipe it travels on. Used by the shared browser stream
 * (/api/stream + /api/stream/subscribe, transport/stream-topics.ts).
 */

import { defaultEngine } from "@/agent/engine";
import { getSessionReplayBuffer } from "@/transport/replay-buffer";
import { NotFoundError } from "@/shared/errors";
import type { SessionListStreamEvent } from "@/agent/session-list";
import type { ServerEvent } from "@/protocol";

/** Where a feed's events go. `end()` = the server ends this feed (no more events). */
export interface FeedSink<E> {
  send: (event: E) => void;
  end: () => void;
  isClosed: () => boolean;
}

export interface SessionFeedRequest {
  sessionId: string | null;
  pageId: string | null;
  takeOver: boolean;
  lastEventId: string;
}

export type SessionFeed =
  | { kind: "error"; status: number; message: string }
  /** Another page is live: this one event (the last canvas, for the dimmed view), then the feed ends. */
  | { kind: "elsewhere"; event: ServerEvent }
  | {
      kind: "live";
      /** The bootstrap, or the events missed since lastEventId. */
      initialEvents: ServerEvent[];
      /**
       * Makes this page the live page and subscribes the sink (call right
       * after the initial events went out). Returns the feed's stop:
       * `gone` = the page went away (tab closed / reload / unsubscribed),
       * not a server-side close.
       */
      start: (sink: FeedSink<ServerEvent>) => (gone: boolean) => void;
    };

/**
 * A page's session feed. One live page per session (agent/live-page.ts): a
 * page that may not connect gets page.elsewhere; `takeOver` is its "Move
 * here". Only real sessions: unknown ids are an error (404).
 */
export async function prepareSessionFeed(req: SessionFeedRequest): Promise<SessionFeed> {
  const { sessionId, pageId, takeOver, lastEventId } = req;
  if (!sessionId) return { kind: "error", status: 400, message: "Missing sessionId" };

  let session;
  try {
    session = await defaultEngine.openSession(sessionId);
  } catch (err) {
    if (err instanceof NotFoundError) return { kind: "error", status: 404, message: err.message };
    throw err;
  }

  if (!pageId) return { kind: "error", status: 400, message: "Missing pageId" };
  const canonical = defaultEngine.canonical(sessionId);
  if (!takeOver && !defaultEngine.pages.canConnect(canonical, pageId)) {
    return { kind: "elsewhere", event: defaultEngine.createPageElsewhereEnvelope(sessionId) };
  }

  /**
   * The ACTIVITY history of a session that has an SDK transcript is rebuilt
   * from it only when the in-memory log is out of date (server restart, or
   * the CLI changed the transcript — Engine.activityHistoryIsCurrent). A
   * session minted here that never ran (started === false) has none yet.
   *
   * Canvas first: the bootstrap goes out NOW with the log as it is, so the
   * canvas renders without waiting for the transcript; when a rebuild was
   * needed, a second bootstrap with the full history follows. The canvas
   * iframe is keyed by tree revision and an unchanged canvas keeps its
   * revision (Engine.readCanvasTree), so the second one does not reload it.
   * Mid-turn the transcript is always newer than the stamp, so a reconnect
   * of a live page (dropped connection) takes this path.
   * Canvas state is not replayed from the transcript — the live canvas
   * reads the agent's entry file from disk (canvas-watcher / readCanvasTree).
   */
  const needsRebuild = session.started !== false && !(await defaultEngine.activityHistoryIsCurrent(sessionId));

  // Reconnect: the missed events, or (gap past the buffer) a fresh
  // bootstrap. New connection: the bootstrap.
  const missed = lastEventId ? getSessionReplayBuffer(canonical).getEventsSince(lastEventId) : null;
  const initialEvents: ServerEvent[] = missed ?? [defaultEngine.createBootstrapEnvelope(sessionId)];

  return {
    kind: "live",
    initialEvents,
    start(sink) {
      // This page is now the live page; another page's feed is taken over.
      const release = defaultEngine.pages.connect(canonical, pageId, () => {
        sink.send(defaultEngine.createTakenOverEnvelope(sessionId));
        sink.end();
      });
      if (sink.isClosed()) {
        // Gone before it started (e.g. while the history check above was
        // awaited): nothing may subscribe now.
        release(true);
        return () => {};
      }

      let unsubscribe: (() => void) | undefined = defaultEngine.subscribe(sessionId, sink.send);

      if (needsRebuild) {
        void defaultEngine
          .loadActivityHistory(sessionId)
          .then(() => {
            if (!sink.isClosed()) sink.send(defaultEngine.createBootstrapEnvelope(sessionId));
          })
          .catch((err) => console.warn("[events] transcript reconstruction failed", err));
      }

      return (gone) => {
        unsubscribe?.();
        unsubscribe = undefined;
        release(gone);
      };
    },
  };
}

/**
 * The app-wide session list (the sidebar's ONLY data source):
 *  1. `snapshot` — the whole list, from the in-memory session index (built
 *     once, in the background); or `failed` when the index could not be
 *     built — the feed then ends and the browser asks again (a retry);
 *  2. then live changes: status flips, upserted rows, removed rows.
 * Subscribing and taking the snapshot happen in the same tick, so no
 * change can fall between them. Returns the feed's stop.
 */
export function openSidebarFeed(sink: FeedSink<SessionListStreamEvent>): () => void {
  let unsubscribe: (() => void) | undefined;
  defaultEngine.startSessionIndex();
  void defaultEngine.sessionIndex.ready().then(
    () => {
      if (sink.isClosed()) return;
      unsubscribe = defaultEngine.sessionList.subscribe(sink.send);
      sink.send({ kind: "snapshot", sessions: defaultEngine.sessionIndex.snapshot() });
    },
    (err) => {
      if (sink.isClosed()) return;
      sink.send({ kind: "failed", error: err instanceof Error ? err.message : String(err) });
      sink.end();
    }
  );
  return () => {
    unsubscribe?.();
    unsubscribe = undefined;
  };
}
