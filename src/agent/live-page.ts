/**
 * Agent Layer: the ONE live page of a session.
 *
 * Every browser page has a page id (sessionStorage: kept across a reload,
 * new per tab). Only one page per session is live: it holds the session's
 * SSE stream, runs run_js and may submit / decide approvals. The server
 * rejects those from any other page (isLive).
 *
 *  - connect(): the page opens its stream. Another page's open stream is
 *    told "taken over" and closed (Move here — or a duplicated tab).
 *  - canConnect(): may a page connect WITHOUT asking? Yes when it is the
 *    live page (reload / reconnect), or no other page is live: no open
 *    stream, and the last one either went away (tab closed) or closed more
 *    than `graceMs` ago (a dropped stream is reconnected by the page ~3 s
 *    later — that gap must not free the session). A dead connection ends
 *    when the 15 s heartbeat write fails; Move here always works anyway.
 */

/** How long a live page that lost its stream keeps the session (reconnect gap). */
export const LIVE_PAGE_GRACE_MS = 8_000;

interface LiveConnection {
  pageId: string;
  takeOver: () => void;
}

/**
 * The live page's stream — exactly one of: open, or closed (when, and
 * whether the page went away — tab closed / reload — or the server ended it).
 */
type PageStream = { kind: "open"; conn: LiveConnection } | { kind: "closed"; at: number; gone: boolean };

interface SessionPage {
  /** The live page (the last one that connected). */
  pageId: string;
  stream: PageStream;
}

export class LivePages {
  private pages = new Map<string, SessionPage>();

  constructor(
    private readonly graceMs = LIVE_PAGE_GRACE_MS,
    private readonly now: () => number = Date.now
  ) {}

  /** True when `pageId` is the session's live page (or nobody holds the session yet). */
  public isLive(sessionId: string, pageId: string | undefined): boolean {
    const page = this.pages.get(sessionId);
    if (!page) return true;
    return !!pageId && page.pageId === pageId;
  }

  /** May `pageId` connect without asking the user? */
  public canConnect(sessionId: string, pageId: string): boolean {
    const page = this.pages.get(sessionId);
    if (!page || page.pageId === pageId) return true;
    if (page.stream.kind === "open") return false;
    return page.stream.gone || this.now() - page.stream.at > this.graceMs;
  }

  /**
   * `pageId` becomes the live page with this stream. Any other open stream
   * of the session is taken over. Returns the stream's close handler:
   * `gone` = the page went away (request aborted), not a server-side close.
   */
  public connect(sessionId: string, pageId: string, takeOver: () => void): (gone: boolean) => void {
    const prev = this.pages.get(sessionId)?.stream;
    const conn: LiveConnection = { pageId, takeOver };
    this.pages.set(sessionId, { pageId, stream: { kind: "open", conn } });
    if (prev?.kind === "open") prev.conn.takeOver();
    return (gone) => {
      const page = this.pages.get(sessionId);
      if (page?.stream.kind !== "open" || page.stream.conn !== conn) return; // already replaced
      this.pages.set(sessionId, { pageId, stream: { kind: "closed", at: this.now(), gone } });
    };
  }

  public forget(sessionId: string): void {
    this.pages.delete(sessionId);
  }
}
