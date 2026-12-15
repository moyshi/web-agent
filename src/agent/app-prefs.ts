/**
 * App-level preferences that Claude Code has no settings key for.
 *
 * - The current working folder: what new sessions and page reloads start in.
 *   Starts as the launch folder (where `web-agent` was run). Starting a
 *   session in another folder makes that the current folder for the rest of
 *   this process. It is NOT persisted: the next fresh start goes back to the
 *   launch folder. A folder that has since disappeared reads as the launch
 *   folder.
 * - The session sidebar's open/closed state, width and "don't ask again" for
 *   leaving a working session. Stored in `~/.claude/web-agent/prefs.json`
 *   (the app state dir, see app-paths.ts).
 * - The Activity panel: open by default; each session's last manual
 *   open/close, the last manual choice in any session (what sessions with no
 *   state of their own start with), the Auto open switch (off by
 *   default) and its width (global, like the sidebar's). Same prefs file.
 * - `tourSeen`: the first-run tour was finished or skipped (once per
 *   install). Same prefs file.
 * - Settings page: `customModels` (model ids added by hand). Same prefs
 *   file. The connection (API key, …) is NOT here: it lives in the
 *   settings.json `env` blocks, see connection.ts.
 */

import fs from "fs";
import path from "path";
import writeFileAtomic from "write-file-atomic";
import { appStateDir, launchDir } from "./app-paths";
import { ACTIVITY_PANEL_WIDTH, SESSIONS_PANEL_WIDTH, clampPanelWidth } from "@/lib/panel-width";

const g = globalThis as unknown as { __webAgentCurrentWorkspace?: string };

function isDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

export function getCurrentWorkspace(): string {
  const last = g.__webAgentCurrentWorkspace;
  return last && isDir(last) ? last : launchDir();
}

export function setCurrentWorkspace(workspacePath: string): void {
  g.__webAgentCurrentWorkspace = workspacePath;
}

/** Test helper: forget the switched folder (back to the launch folder). */
export function resetCurrentWorkspace(): void {
  delete g.__webAgentCurrentWorkspace;
}

export function appPrefsPath(): string {
  return path.join(appStateDir(), "prefs.json");
}

export const SIDEBAR_DEFAULT_WIDTH = SESSIONS_PANEL_WIDTH.default;

export interface SidebarPrefs {
  open: boolean;
  width: number;
  /** "Don't ask again" ticked on the leave-a-working-session question. */
  skipLeaveConfirm: boolean;
}

export const DEFAULT_SIDEBAR_PREFS: SidebarPrefs = {
  open: true,
  width: SIDEBAR_DEFAULT_WIDTH,
  skipLeaveConfirm: false,
};

/**
 * Activity panel prefs as stored. Only MANUAL open/close is stored (auto
 * open/close never writes): each session's own state, plus the last manual
 * choice in any session, which sessions with no state of their own start with.
 */
export interface StoredActivityPanelPrefs {
  /** Last manual open/close in any session; absent → open. */
  lastOpen?: boolean;
  /** Auto open switch (global); absent → off. */
  autoOpen?: boolean;
  /** Each session's last manual open/close. */
  sessions?: Record<string, boolean>;
  /** Panel width in px (global, like the sidebar's); absent → default. */
  width?: number;
}

/** What one session's page starts with. */
export interface ActivityPanelPrefs {
  open: boolean;
  autoOpen: boolean;
  width: number;
}

export const DEFAULT_ACTIVITY_PANEL_PREFS: ActivityPanelPrefs = {
  open: true,
  autoOpen: false,
  width: ACTIVITY_PANEL_WIDTH.default,
};

/** A validated client patch: `open` is a manual open/close in `sessionId`. */
export interface ActivityPanelPatch {
  autoOpen?: boolean;
  open?: boolean;
  sessionId?: string;
  width?: number;
}

interface AppPrefs {
  sidebar?: Partial<SidebarPrefs>;
  /** Theme id new sessions start with (the last one picked). */
  sessionTheme?: string;
  activityPanel?: StoredActivityPanelPrefs;
  /** The first-run tour was finished or skipped (once per install). */
  tourSeen?: boolean;
  /** Model ids the user added (shown after the SDK's list). */
  customModels?: string[];
}

function readPrefs(file: string): AppPrefs {
  try {
    const obj = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    const prefs: AppPrefs = {};
    if (obj.sidebar && typeof obj.sidebar === "object") prefs.sidebar = obj.sidebar as Partial<SidebarPrefs>;
    if (typeof obj.sessionTheme === "string") prefs.sessionTheme = obj.sessionTheme;
    if (obj.activityPanel && typeof obj.activityPanel === "object") {
      prefs.activityPanel = cleanActivityPanel(obj.activityPanel as Record<string, unknown>);
    }
    if (typeof obj.tourSeen === "boolean") prefs.tourSeen = obj.tourSeen;
    if (Array.isArray(obj.customModels)) {
      prefs.customModels = obj.customModels.filter((m): m is string => typeof m === "string" && isModelId(m));
    }
    return prefs;
  } catch {
    return {};
  }
}

function writePrefs(file: string, prefs: AppPrefs): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeFileAtomic.sync(file, JSON.stringify(prefs, null, 2));
}

// ------------------------------------------------------------ custom models

/** A model id a user may add: one token, no spaces, ≤ 200 chars. */
export function isModelId(value: string): boolean {
  return value.length > 0 && value.length <= 200 && /^[^\s]+$/.test(value);
}

/** Model ids the user added, in the order added. */
export function getCustomModels(file = appPrefsPath()): string[] {
  return readPrefs(file).customModels ?? [];
}

/** Validates a `{ add?: id, remove?: id }` patch (the route answers 400). */
export function parseCustomModelsPatch(body: unknown): { add?: string; remove?: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("customModels must be an object");
  const patch: { add?: string; remove?: string } = {};
  for (const [key, value] of Object.entries(body as Record<string, unknown>)) {
    if (key !== "add" && key !== "remove") throw new Error(`Unknown customModels action: ${key}`);
    const id = typeof value === "string" ? value.trim() : "";
    if (!isModelId(id)) throw new Error(`customModels.${key} must be a model id with no spaces`);
    patch[key] = id;
  }
  if (!patch.add && !patch.remove) throw new Error("customModels needs add or remove");
  return patch;
}

/** Pure: adds (no duplicate) / removes an id. */
export function applyCustomModelsPatch(list: string[], patch: { add?: string; remove?: string }): string[] {
  let next = patch.remove ? list.filter((m) => m !== patch.remove) : [...list];
  if (patch.add && !next.includes(patch.add)) next = [...next, patch.add];
  return next;
}

/** Stores a validated patch; returns the new list. Write failures throw. */
export function setCustomModels(patch: { add?: string; remove?: string }, file = appPrefsPath()): string[] {
  const prefs = readPrefs(file);
  const next = applyCustomModelsPatch(prefs.customModels ?? [], patch);
  writePrefs(file, { ...prefs, customModels: next });
  return next;
}

/** The theme id new sessions start with, if one was ever picked. */
export function getSessionThemePref(file = appPrefsPath()): string | undefined {
  return readPrefs(file).sessionTheme;
}

/** Remembers the picked session theme for the next new session. Write failures throw. */
export function setSessionThemePref(themeId: string, file = appPrefsPath()): void {
  writePrefs(file, { ...readPrefs(file), sessionTheme: themeId });
}

export function clampSidebarWidth(width: number): number {
  return clampPanelWidth(width, SESSIONS_PANEL_WIDTH);
}

/** Stored sidebar prefs, each field validated (bad/missing → its default). */
export function getSidebarPrefs(file = appPrefsPath()): SidebarPrefs {
  const s = readPrefs(file).sidebar ?? {};
  return {
    open: typeof s.open === "boolean" ? s.open : DEFAULT_SIDEBAR_PREFS.open,
    width: typeof s.width === "number" ? clampSidebarWidth(s.width) : DEFAULT_SIDEBAR_PREFS.width,
    skipLeaveConfirm:
      typeof s.skipLeaveConfirm === "boolean" ? s.skipLeaveConfirm : DEFAULT_SIDEBAR_PREFS.skipLeaveConfirm,
  };
}

/**
 * Validates a client patch: unknown keys or wrong types throw (the route
 * answers 400) — nothing is silently dropped.
 */
export function parseSidebarPatch(body: unknown): Partial<SidebarPrefs> {
  if (!body || typeof body !== "object") throw new Error("Sidebar prefs must be an object");
  const patch: Partial<SidebarPrefs> = {};
  for (const [key, value] of Object.entries(body as Record<string, unknown>)) {
    if (key === "open" || key === "skipLeaveConfirm") {
      if (typeof value !== "boolean") throw new Error(`sidebar.${key} must be a boolean`);
      patch[key] = value;
    } else if (key === "width") {
      if (typeof value !== "number" || !Number.isFinite(value)) throw new Error("sidebar.width must be a number");
      patch.width = clampSidebarWidth(value);
    } else {
      throw new Error(`Unknown sidebar pref: ${key}`);
    }
  }
  return patch;
}

/** Merges a validated patch into the stored sidebar prefs. Write failures throw. */
export function setSidebarPrefs(patch: Partial<SidebarPrefs>, file = appPrefsPath()): SidebarPrefs {
  const prefs = readPrefs(file);
  const next = { ...getSidebarPrefs(file), ...patch };
  writePrefs(file, { ...prefs, sidebar: next });
  return next;
}

// ------------------------------------------------------------ first-run tour

/** Whether the first-run tour was finished or skipped (absent/bad → false). */
export function getTourSeen(file = appPrefsPath()): boolean {
  return readPrefs(file).tourSeen === true;
}

/** Validates the client's `tourSeen` (the route answers 400 on a non-boolean). */
export function parseTourSeen(value: unknown): boolean {
  if (typeof value !== "boolean") throw new Error("tourSeen must be a boolean");
  return value;
}

/** Stores the tour flag, keeping every other pref. Write failures throw. */
export function setTourSeen(seen: boolean, file = appPrefsPath()): boolean {
  writePrefs(file, { ...readPrefs(file), tourSeen: seen });
  return seen;
}

// ------------------------------------------------------------ activity panel

/** Stored activity panel prefs with every bad field dropped. */
function cleanActivityPanel(raw: Record<string, unknown>): StoredActivityPanelPrefs {
  const out: StoredActivityPanelPrefs = {};
  if (typeof raw.lastOpen === "boolean") out.lastOpen = raw.lastOpen;
  if (typeof raw.autoOpen === "boolean") out.autoOpen = raw.autoOpen;
  if (typeof raw.width === "number") out.width = clampPanelWidth(raw.width, ACTIVITY_PANEL_WIDTH);
  if (raw.sessions && typeof raw.sessions === "object" && !Array.isArray(raw.sessions)) {
    const sessions: Record<string, boolean> = {};
    for (const [id, open] of Object.entries(raw.sessions as Record<string, unknown>)) {
      if (typeof open === "boolean") sessions[id] = open;
    }
    out.sessions = sessions;
  }
  return out;
}

/** Pure: what a session starts with — its own state, else the last manual choice, else open. */
export function resolveActivityPanel(stored: StoredActivityPanelPrefs, sessionId?: string): ActivityPanelPrefs {
  const own = sessionId !== undefined && stored.sessions ? stored.sessions[sessionId] : undefined;
  return {
    open: typeof own === "boolean" ? own : (stored.lastOpen ?? DEFAULT_ACTIVITY_PANEL_PREFS.open),
    autoOpen: stored.autoOpen ?? DEFAULT_ACTIVITY_PANEL_PREFS.autoOpen,
    width: stored.width ?? DEFAULT_ACTIVITY_PANEL_PREFS.width,
  };
}

/** Pure: a manual open/close sets the session's state AND the last choice. */
export function applyActivityPanelPatch(
  stored: StoredActivityPanelPrefs,
  patch: ActivityPanelPatch
): StoredActivityPanelPrefs {
  const next: StoredActivityPanelPrefs = { ...stored };
  if (patch.autoOpen !== undefined) next.autoOpen = patch.autoOpen;
  if (patch.width !== undefined) next.width = patch.width;
  if (patch.open !== undefined && patch.sessionId !== undefined) {
    next.lastOpen = patch.open;
    next.sessions = { ...stored.sessions, [patch.sessionId]: patch.open };
  }
  return next;
}

/** Pure: forget a deleted session's state. */
export function pruneActivityPanelSession(
  stored: StoredActivityPanelPrefs,
  sessionId: string
): StoredActivityPanelPrefs {
  if (!stored.sessions || !(sessionId in stored.sessions)) return stored;
  const sessions = { ...stored.sessions };
  delete sessions[sessionId];
  return { ...stored, sessions };
}

/**
 * Validates a client patch: unknown keys or wrong types throw (the route
 * answers 400). `open` needs the `sessionId` it was clicked in.
 */
export function parseActivityPanelPatch(body: unknown): ActivityPanelPatch {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new Error("Activity panel prefs must be an object");
  }
  const patch: ActivityPanelPatch = {};
  for (const [key, value] of Object.entries(body as Record<string, unknown>)) {
    if (key === "open" || key === "autoOpen") {
      if (typeof value !== "boolean") throw new Error(`activityPanel.${key} must be a boolean`);
      patch[key] = value;
    } else if (key === "sessionId") {
      if (typeof value !== "string" || !value || value.length > 200) {
        throw new Error("activityPanel.sessionId must be a non-empty string");
      }
      patch.sessionId = value;
    } else if (key === "width") {
      if (typeof value !== "number" || !Number.isFinite(value)) throw new Error("activityPanel.width must be a number");
      patch.width = clampPanelWidth(value, ACTIVITY_PANEL_WIDTH);
    } else {
      throw new Error(`Unknown activity panel pref: ${key}`);
    }
  }
  if (patch.open !== undefined && patch.sessionId === undefined) {
    throw new Error("activityPanel.open needs a sessionId");
  }
  return patch;
}

/** What `sessionId`'s page starts with (no id → the new-session default). */
export function getActivityPanelPrefs(sessionId?: string, file = appPrefsPath()): ActivityPanelPrefs {
  return resolveActivityPanel(readPrefs(file).activityPanel ?? {}, sessionId);
}

/** Stores a validated patch; returns the session's resolved prefs. Write failures throw. */
export function setActivityPanelPrefs(patch: ActivityPanelPatch, file = appPrefsPath()): ActivityPanelPrefs {
  const prefs = readPrefs(file);
  const next = applyActivityPanelPatch(prefs.activityPanel ?? {}, patch);
  writePrefs(file, { ...prefs, activityPanel: next });
  return resolveActivityPanel(next, patch.sessionId);
}

/** Drops a deleted session's open/closed state (no write when it had none). Write failures throw. */
export function forgetActivityPanelSession(sessionId: string, file = appPrefsPath()): void {
  const prefs = readPrefs(file);
  const stored = prefs.activityPanel ?? {};
  const next = pruneActivityPanelSession(stored, sessionId);
  if (next !== stored) writePrefs(file, { ...prefs, activityPanel: next });
}
