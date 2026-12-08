/**
 * Session history sidebar — view model (pure, no React).
 *
 *  - groupSessions: rows → folder groups. Current folder first (expanded by
 *    default), the others after it sorted by their newest session; rows
 *    newest first inside each group. The session you're in is always
 *    shown — as "New session" until its first message lands in Claude
 *    Code's list. The filter matches titles across every folder.
 *  - applyListEvent: the app-wide stream's live changes.
 */

import type { SessionListEvent, SessionListStreamEvent, SidebarSession } from "@/agent/session-list";

export type { SessionListEvent, SessionListStreamEvent, SidebarSession, SidebarStatus } from "@/agent/session-list";

export const GROUP_PAGE_SIZE = 20;

export interface SidebarGroup {
  /** Folder path as Claude Code reported it (the first row's spelling). */
  folder: string;
  /** Last path segment (header label); full path on hover. */
  name: string;
  isCurrent: boolean;
  sessions: SidebarSession[];
}

/** Path identity: separators unified, trailing slash dropped, drive paths case-insensitive. */
export function folderKey(folder: string): string {
  let key = folder.replace(/\\/g, "/").replace(/\/+$/, "");
  if (/^[a-zA-Z]:/.test(key)) key = key.toLowerCase();
  return key;
}

export function folderName(folder: string): string {
  const parts = folder.replace(/\\/g, "/").replace(/\/+$/, "").split("/");
  return parts[parts.length - 1] || folder;
}

export function groupSessions(
  rows: SidebarSession[],
  opts: { currentFolder?: string; currentSessionId?: string; filter?: string; now?: number }
): SidebarGroup[] {
  const list = [...rows];
  if (
    opts.currentSessionId &&
    opts.currentFolder &&
    !list.some((r) => r.sessionId === opts.currentSessionId)
  ) {
    list.push({
      sessionId: opts.currentSessionId,
      title: "New session",
      folder: opts.currentFolder,
      lastModified: opts.now ?? Date.now(),
      status: "idle",
      forked: false,
    });
  }

  const needle = (opts.filter ?? "").trim().toLowerCase();
  const filtered = needle ? list.filter((r) => r.title.toLowerCase().includes(needle)) : list;

  const byKey = new Map<string, SidebarGroup>();
  const currentKey = opts.currentFolder ? folderKey(opts.currentFolder) : undefined;
  for (const row of filtered) {
    const key = folderKey(row.folder);
    let group = byKey.get(key);
    if (!group) {
      group = { folder: row.folder, name: folderName(row.folder), isCurrent: key === currentKey, sessions: [] };
      byKey.set(key, group);
    }
    group.sessions.push(row);
  }
  // The current folder always has a group (its "+" starts a session there),
  // unless a filter is narrowing the list.
  if (currentKey && opts.currentFolder && !byKey.has(currentKey) && !needle) {
    byKey.set(currentKey, {
      folder: opts.currentFolder,
      name: folderName(opts.currentFolder),
      isCurrent: true,
      sessions: [],
    });
  }

  const groups = [...byKey.values()];
  for (const g of groups) g.sessions.sort((a, b) => b.lastModified - a.lastModified);
  const newest = (g: SidebarGroup) => g.sessions[0]?.lastModified ?? Infinity;
  groups.sort((a, b) => {
    if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
    return newest(b) - newest(a);
  });
  return groups;
}

/** Live list change → next rows. A status for an unknown row is ignored (it shows up with its first turn). */
export function applyListEvent(rows: SidebarSession[], event: SessionListEvent): SidebarSession[] {
  if (event.kind === "status") {
    let changed = false;
    const next = rows.map((r) => {
      if (r.sessionId !== event.sessionId || r.status === event.status) return r;
      changed = true;
      return { ...r, status: event.status };
    });
    return changed ? next : rows;
  }
  if (event.kind === "remove") {
    const next = rows.filter((r) => r.sessionId !== event.sessionId);
    return next.length === rows.length ? rows : next;
  }
  const idx = rows.findIndex((r) => r.sessionId === event.session.sessionId);
  if (idx < 0) return [event.session, ...rows];
  const next = [...rows];
  next[idx] = event.session;
  return next;
}

// ------------------------------------------------------------ list sync

/**
 * The rows, fed ONLY by the "sidebar" topic of the shared stream (/api/stream):
 * its first event is the whole list (`snapshot`, sent in the same server
 * tick as the subscription, so nothing falls in between), then live
 * changes. A reconnect sends a fresh snapshot, which replaces the rows.
 * `failed` = the list could not be built (the stream reconnects to retry).
 */
export interface SidebarListState {
  rows: SidebarSession[];
  /** A snapshot (or failure) has arrived at least once (skeleton until then). */
  loaded: boolean;
  /** The last snapshot attempt failed (message shown); cleared by the next snapshot. */
  error: string | null;
}

export type SidebarListAction =
  | { type: "stream"; event: SessionListStreamEvent }
  | { type: "localRename"; sessionId: string; title: string }
  | { type: "dismissError" };

export const INITIAL_SIDEBAR_LIST: SidebarListState = { rows: [], loaded: false, error: null };

export function sidebarListReducer(state: SidebarListState, action: SidebarListAction): SidebarListState {
  if (action.type === "dismissError") return state.error ? { ...state, error: null } : state;
  if (action.type === "localRename") {
    // Shown at once; the stream pushes the server's row too.
    return {
      ...state,
      rows: state.rows.map((r) => (r.sessionId === action.sessionId ? { ...r, title: action.title } : r)),
    };
  }
  const event = action.event;
  if (event.kind === "snapshot") return { rows: event.sessions, loaded: true, error: null };
  if (event.kind === "failed") return { ...state, loaded: true, error: event.error };
  return { ...state, rows: applyListEvent(state.rows, event) };
}

// --------------------------------------------------------------- overlay

/**
 * The sidebar's one overlay at a time: a row's action menu, the inline
 * rename of a row, or the "session still working" leave confirmation.
 */
export type SidebarOverlay =
  | { kind: "none" }
  | { kind: "menu"; sessionId: string }
  | { kind: "rename"; sessionId: string; value: string }
  | { kind: "confirm"; go: () => void; dontAsk: boolean };

export const NO_OVERLAY: SidebarOverlay = { kind: "none" };

// ------------------------------------------------------------------ prefs

/**
 * Server prefs (GET /api/prefs) merged under the user's own changes: a
 * key the user already changed in this page (Ctrl+B before the fetch
 * resolved) keeps the user's value.
 */
export function mergeLoadedPrefs<T extends object>(server: T, local: T, touched: ReadonlySet<keyof T>): T {
  const next = { ...server };
  for (const k of touched) next[k] = local[k];
  return next;
}

// ------------------------------------------------------- single flight

/**
 * One create action at a time (new session / fork / folder pick): a second
 * click while one runs is refused instead of starting a second session.
 */
export function createSingleFlight() {
  let running = false;
  return {
    get running() {
      return running;
    },
    /** Runs `fn` unless one is running; undefined = refused. */
    run<R>(fn: () => Promise<R>): Promise<R> | undefined {
      if (running) return undefined;
      running = true;
      return fn().finally(() => {
        running = false;
      });
    },
  };
}

/** "now", "5m", "3h", "2d", "4w", then a date. */
export function timeAgo(ms: number, now = Date.now()): string {
  const s = Math.max(0, Math.floor((now - ms) / 1000));
  if (s < 60) return "now";
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  const d = Math.floor(h / 24);
  if (d < 7) return `${d}d`;
  if (d < 35) return `${Math.floor(d / 7)}w`;
  return new Date(ms).toLocaleDateString();
}

/** Ctrl+B / ⌘B toggles the sidebar. */
export function isSidebarToggleKey(e: { key: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean }): boolean {
  return (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "b";
}

/** Ctrl+Alt+B / ⌘⌥B toggles the Activity panel (the right-hand twin of Ctrl+B). */
export function isActivityToggleKey(e: { code?: string; key: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean }): boolean {
  // `code`: on macOS ⌥B types "∫", so `key` is not "b".
  const isB = e.code ? e.code === "KeyB" : e.key.toLowerCase() === "b";
  return (e.ctrlKey || e.metaKey) && e.altKey && !e.shiftKey && isB;
}
