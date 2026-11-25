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
 */

import fs from "fs";
import path from "path";
import { appStateDir, launchDir } from "./app-paths";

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

export const SIDEBAR_DEFAULT_WIDTH = 260;
export const SIDEBAR_MIN_WIDTH = 180;
export const SIDEBAR_MAX_WIDTH = 520;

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

interface AppPrefs {
  sidebar?: Partial<SidebarPrefs>;
  /** Theme id new sessions start with (the last one picked). */
  sessionTheme?: string;
}

function readPrefs(file: string): AppPrefs {
  try {
    const obj = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    const prefs: AppPrefs = {};
    if (obj.sidebar && typeof obj.sidebar === "object") prefs.sidebar = obj.sidebar as Partial<SidebarPrefs>;
    if (typeof obj.sessionTheme === "string") prefs.sessionTheme = obj.sessionTheme;
    return prefs;
  } catch {
    return {};
  }
}

function writePrefs(file: string, prefs: AppPrefs): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(prefs, null, 2), "utf8");
  fs.renameSync(tmp, file);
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
  if (!Number.isFinite(width)) return SIDEBAR_DEFAULT_WIDTH;
  return Math.round(Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, width)));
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
