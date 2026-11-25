/**
 * Session history sidebar — server side.
 *
 * The list comes from Claude Code's own session list (SDK `listSessions()`
 * across every project dir) — there is no folder list of our own. Only
 * sessions started in web-agent are shown: the ones with a web-agent
 * record (sidecar under ~/.claude/web-agent/sessions/, or in memory;
 * legacy per-project sidecars are copied there first, session-migration.ts).
 * Terminal-only Claude Code sessions are hidden.
 *
 * The rows live in memory (session-index.ts): one full listing, then
 * per-session updates.
 *
 * Live: one app-wide feed (SessionListFeed) pushes list changes — a status
 * flip (working / waiting / idle), an upserted row (new / done / renamed)
 * or a removed row (deleted).
 */

import type { SDKSessionInfo } from "@anthropic-ai/claude-agent-sdk";
import { classifyStatus, type NativeSessionStatus } from "@/protocol/session-status";

/** Sidebar dot: green = working, amber = waiting for you, none = idle. */
export type SidebarStatus = "working" | "waiting" | "idle";

export interface SidebarSession {
  sessionId: string;
  /** /rename title → auto summary → first prompt (the SDK's own order). */
  title: string;
  /** Working directory (the folder group). */
  folder: string;
  /** Last activity, ms since epoch. */
  lastModified: number;
  status: SidebarStatus;
  forked: boolean;
}

/** What the list needs from a web-agent record. */
export interface SidebarRecord {
  workspacePath: string;
  isForkedFrom?: string;
}

export type SessionListChange = "new" | "done" | "renamed";

/** A live change to the list (pushed to every open sidebar). */
export type SessionListEvent =
  | { kind: "status"; sessionId: string; status: SidebarStatus }
  | { kind: "upsert"; change: SessionListChange; session: SidebarSession }
  | { kind: "remove"; sessionId: string };

/**
 * What the sidebar stream sends: first the whole list (`snapshot`, or
 * `failed` when it could not be built — the stream then closes and the
 * browser reconnects), then live changes.
 */
export type SessionListStreamEvent =
  | SessionListEvent
  | { kind: "snapshot"; sessions: SidebarSession[] }
  | { kind: "failed"; error: string };

/** The shared classification (protocol/session-status), folded to the sidebar's three dots. */
export function sidebarStatus(status: NativeSessionStatus | undefined): SidebarStatus {
  const cls = classifyStatus(status);
  return cls === "working" ? "working" : "idle";
}

/** Title in the spec's order: /rename title → auto summary → first prompt. */
export function sidebarTitle(info: Pick<SDKSessionInfo, "customTitle" | "summary" | "firstPrompt">): string {
  const pick = [info.customTitle, info.summary, info.firstPrompt].find(
    (t): t is string => typeof t === "string" && t.trim().length > 0
  );
  return pick ? pick.trim() : "Untitled session";
}

export function toSidebarSession(
  info: SDKSessionInfo,
  record: SidebarRecord,
  status: SidebarStatus
): SidebarSession {
  return {
    sessionId: info.sessionId,
    title: sidebarTitle(info),
    folder: info.cwd || record.workspacePath,
    lastModified: info.lastModified,
    status,
    forked: Boolean(record.isForkedFrom),
  };
}

/** App-wide fan-out of list changes (one stream for every open page). */
export class SessionListFeed {
  private listeners = new Set<(event: SessionListEvent) => void>();

  public subscribe(listener: (event: SessionListEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  public publish(event: SessionListEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // a closed client stream must not break the others
      }
    }
  }

  public get size(): number {
    return this.listeners.size;
  }
}
