/**
 * Claude Code's settings levels (scopes) and the project folder they belong
 * to, as the Settings page and the agent env see them:
 *
 *   user     ~/.claude/settings.json ($CLAUDE_CONFIG_DIR/settings.json)
 *   project  <folder>/.claude/settings.json        (shared, usually committed)
 *   local    <folder>/.claude/settings.local.json  (this machine only)
 *
 * `<folder>` is the current project: a session's working folder (its cwd),
 * exactly as Claude Code reads project/local settings from the folder it
 * runs in, or the start screen's folder (see transport/request-folder.ts).
 */

import path from "path";
import type { Env } from "./app-paths";
import { claudeConfigDir } from "./app-paths";

export const SETTINGS_LEVELS = ["user", "project", "local"] as const;
export type SettingsLevel = (typeof SETTINGS_LEVELS)[number];

export function isSettingsLevel(value: unknown): value is SettingsLevel {
  return typeof value === "string" && (SETTINGS_LEVELS as readonly string[]).includes(value);
}

/** The settings.json file of one level (project/local: of `folder`). */
export function settingsLevelPath(level: SettingsLevel, folder: string, env: Env = process.env): string {
  if (level === "user") return path.join(claudeConfigDir(env), "settings.json");
  return path.join(folder, ".claude", level === "project" ? "settings.json" : "settings.local.json");
}

/**
 * The settings files Claude Code reads for a session in `folder`, lowest
 * first (user, project, local). A folder whose project file IS the user
 * file (the config folder's parent) lists it once.
 */
export function settingsLevelFiles(folder: string, env: Env = process.env): string[] {
  const seen = new Set<string>();
  return SETTINGS_LEVELS.map((level) => settingsLevelPath(level, folder, env)).filter((file) => {
    const key = folderKey(file);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** One key per folder (case-insensitive on Windows / macOS default volumes). */
export function folderKey(folder: string): string {
  const resolved = path.resolve(folder);
  return process.platform === "win32" || process.platform === "darwin" ? resolved.toLowerCase() : resolved;
}
