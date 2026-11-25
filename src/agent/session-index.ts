/**
 * In-memory index of the sidebar's rows (web-agent sessions only).
 *
 * Before: every GET /api/sessions/sidebar re-listed every Claude Code
 * transcript on disk (SDK listSessions over all projects), ran the legacy
 * sidecar migration and read each record from disk, on the thread that
 * also serves the page (~200 ms per request, twice per page load).
 *
 * Now the full listing runs ONCE (the first `ready()`, kicked off when a
 * page starts loading), and after that the index only changes per session:
 *  - this app's own changes (turn ended, first message, rename, fork,
 *    delete) → `refresh(id)` / `remove(id)` from the engine;
 *  - changes made outside the app (the `claude` CLI resuming a session)
 *    → the transcript watcher (session-index-watcher.ts) → `refresh(id)`.
 * `snapshot()` answers from memory; the dot status is read live.
 *
 * Errors are not swallowed: a failed build rejects `ready()` (the route
 * answers 500) and the next `ready()` tries again.
 */

import type { SDKSessionInfo } from "@anthropic-ai/claude-agent-sdk";
import {
  toSidebarSession,
  type SidebarRecord,
  type SidebarSession,
  type SidebarStatus,
} from "./session-list";

export interface SessionIndexDeps {
  /** Full listing (SDK listSessions over every project) — used once, by the build. */
  listSessions: () => Promise<SDKSessionInfo[]>;
  /** One session's fresh info (SDK getSessionInfo); undefined = no transcript yet. */
  sessionInfo: (sessionId: string) => Promise<SDKSessionInfo | undefined>;
  /** The web-agent record, or undefined (terminal-only / deleted session). */
  findRecord: (sessionId: string) => SidebarRecord | undefined;
  /** Live dot status. */
  status: (sessionId: string) => SidebarStatus;
}

interface Entry {
  info: SDKSessionInfo;
  record: SidebarRecord;
}

export class SessionIndex {
  private readonly entries = new Map<string, Entry>();
  /** Ids changed by refresh/remove while the build was running: the build must not overwrite them. */
  private readonly touched = new Set<string>();
  private build?: Promise<void>;
  private built = false;

  constructor(private readonly deps: SessionIndexDeps) {}

  /** Builds the index once; concurrent callers share the same build. */
  public ready(): Promise<void> {
    if (this.built) return Promise.resolve();
    this.build ??= this.runBuild().then(
      () => {
        this.built = true;
      },
      (err) => {
        this.build = undefined; // the next call retries
        throw err;
      }
    );
    return this.build;
  }

  /** Starts the build without waiting (a page is loading); a failure is reported when someone awaits `ready()`. */
  public warm(): void {
    this.ready().catch(() => {});
  }

  public get isBuilt(): boolean {
    return this.built;
  }

  /** Claude Code's full list, kept to the sessions that have a web-agent record. */
  private async runBuild(): Promise<void> {
    const all = await this.deps.listSessions();
    for (const info of all) {
      if (this.touched.has(info.sessionId)) continue; // a newer refresh/remove wins
      const record = this.deps.findRecord(info.sessionId);
      if (record) this.entries.set(info.sessionId, { info, record });
    }
    this.touched.clear();
  }

  /** Every row, newest first (dot status read now). */
  public snapshot(): SidebarSession[] {
    const rows: SidebarSession[] = [];
    for (const [id, e] of this.entries) rows.push(toSidebarSession(e.info, e.record, this.deps.status(id)));
    return rows.sort((a, b) => b.lastModified - a.lastModified);
  }

  public has(sessionId: string): boolean {
    return this.entries.has(sessionId);
  }

  /**
   * Re-reads one session (SDK getSessionInfo). Returns its row, or
   * undefined when it is not a sidebar row (no record, or no transcript yet).
   */
  public async refresh(sessionId: string): Promise<SidebarSession | undefined> {
    if (!this.built) this.touched.add(sessionId);
    const record = this.deps.findRecord(sessionId);
    if (!record) {
      this.entries.delete(sessionId);
      return undefined;
    }
    const info = await this.deps.sessionInfo(sessionId);
    if (!info) return undefined;
    // Deleted while getSessionInfo ran → stay deleted.
    if (!this.deps.findRecord(sessionId)) return undefined;
    this.entries.set(sessionId, { info, record });
    return toSidebarSession(info, record, this.deps.status(sessionId));
  }

  /** Drops a row (session deleted). True when it was there. */
  public remove(sessionId: string): boolean {
    if (!this.built) this.touched.add(sessionId);
    return this.entries.delete(sessionId);
  }
}
