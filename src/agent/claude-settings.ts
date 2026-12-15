/**
 * Remembered model + effort, stored where Claude Code keeps them: the user's
 * `~/.claude/settings.json` (`$CLAUDE_CONFIG_DIR/settings.json` when set),
 * keys `model` and `effortLevel` — the same keys `/model` and `/effort`
 * write, so the CLI and this app share one remembered choice.
 *
 * Every reader / writer takes the file, so the Settings page uses them on
 * each level (user, project, local: settings-levels.ts); the default is the
 * user file.
 * Writes are read-modify-write: every other key in the file is kept. An
 * unreadable / non-JSON settings file is an error (never clobbered).
 * Like Claude Code, `max` effort is session-only and never persisted, and
 * the "default" model row means "no `model` key".
 */

import fs from "fs";
import os from "os";
import path from "path";
import writeFileAtomic from "write-file-atomic";
import type { EffortLevel, PermissionMode } from "@anthropic-ai/claude-agent-sdk";

export type { EffortLevel, PermissionMode };

export const EFFORT_LEVELS: readonly EffortLevel[] = ["low", "medium", "high", "xhigh", "max"];

export function isEffortLevel(value: unknown): value is EffortLevel {
  return typeof value === "string" && (EFFORT_LEVELS as readonly string[]).includes(value);
}

/** The SDK's model row that means "Claude Code's default model". */
export const DEFAULT_MODEL_VALUE = "default";

export interface ModelPrefs {
  model?: string;
  effort?: EffortLevel;
}

/**
 * A client's `{ model, effort }` pick. Empty strings mean "default";
 * an effort that is not an SDK level is an error.
 */
export function parseModelPick(body: { model?: unknown; effort?: unknown }): ModelPrefs {
  const model = typeof body.model === "string" && body.model.trim() ? body.model.trim() : undefined;
  if (body.effort !== undefined && body.effort !== null && body.effort !== "" && !isEffortLevel(body.effort)) {
    throw new Error(`Unknown effort level: ${String(body.effort)}`);
  }
  const effort = isEffortLevel(body.effort) ? body.effort : undefined;
  return {
    ...(model && model !== DEFAULT_MODEL_VALUE ? { model } : {}),
    ...(effort ? { effort } : {}),
  };
}

export function claudeSettingsPath(): string {
  const dir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
  return path.join(dir, "settings.json");
}

/**
 * A settings.json as an object: missing / empty → {}; unreadable, not JSON
 * or not an object → throws (so a broken file is never clobbered).
 */
export function readSettingsObject(file: string): Record<string, unknown> {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw err;
  }
  if (raw.trim() === "") return {};
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${file} is not a JSON object`);
  }
  return parsed as Record<string, unknown>;
}

/**
 * Read-modify-write of one settings.json: `mutate` changes the parsed
 * object in place; every other key is kept. A broken file throws before
 * anything is written. Written atomically (the folder is created if needed).
 */
export function updateSettingsFile(file: string, mutate: (obj: Record<string, unknown>) => void): void {
  const obj = readSettingsObject(file);
  mutate(obj);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeFileAtomic.sync(file, JSON.stringify(obj, null, 2) + "\n");
}

/** The remembered model/effort; empty when nothing is remembered. */
export function readModelPrefs(file = claudeSettingsPath()): ModelPrefs {
  const obj = readSettingsObject(file);
  return {
    ...(typeof obj.model === "string" && obj.model.trim() ? { model: obj.model.trim() } : {}),
    ...(isEffortLevel(obj.effortLevel) ? { effort: obj.effortLevel } : {}),
  };
}

/**
 * The model/effort a new session starts with, in Claude Code's order:
 * `ANTHROPIC_MODEL` (e.g. a gateway's `z-ai/glm-5.3`) beats the remembered
 * settings.json model, exactly as in the CLI. `supportedModels()` lists the
 * env model as its own row (value = the id), so the picker shows it selected.
 * `files` = the settings levels, lowest first (user, project, local: see
 * settingsLevelFiles): a higher level's key wins, as Claude Code merges them.
 * A broken User file throws; a broken project / local file is skipped.
 */
export function startModelPrefs(
  env: Record<string, string | undefined> = process.env,
  files: string | string[] = claudeSettingsPath()
): ModelPrefs {
  let prefs: ModelPrefs = {};
  [files].flat().forEach((file, i) => {
    try {
      prefs = { ...prefs, ...readModelPrefs(file) };
    } catch (err) {
      if (i === 0) throw err;
    }
  });
  const envModel = env.ANTHROPIC_MODEL?.trim();
  return envModel ? { ...prefs, model: envModel } : prefs;
}

/** Remembers a model/effort pick (undefined = remove the key → Claude Code's default). */
export function writeModelPrefs(prefs: ModelPrefs, file = claudeSettingsPath()): void {
  updateSettingsFile(file, (obj) => {
    if (prefs.model && prefs.model !== DEFAULT_MODEL_VALUE) obj.model = prefs.model;
    else delete obj.model;
    // `max` is session-only in Claude Code: it is applied, never persisted.
    if (prefs.effort && prefs.effort !== "max") obj.effortLevel = prefs.effort;
    else if (!prefs.effort) delete obj.effortLevel;
  });
}

// ------------------------------------------------- default permission mode

/** Claude Code's permission modes (`permissions.defaultMode`). */
export const PERMISSION_MODES: readonly PermissionMode[] = [
  "default",
  "acceptEdits",
  "plan",
  "auto",
  "dontAsk",
  "bypassPermissions",
];

export function isPermissionMode(value: unknown): value is PermissionMode {
  return typeof value === "string" && (PERMISSION_MODES as readonly string[]).includes(value);
}

/**
 * `permissions.defaultMode`: what a session runs in when no mode was picked
 * in its Permissions drawer (Claude Code applies it; web-agent omits
 * `permissionMode`). Undefined = not set → "default".
 */
export function readDefaultMode(file = claudeSettingsPath()): PermissionMode | undefined {
  const perms = readSettingsObject(file).permissions;
  const mode = perms && typeof perms === "object" ? (perms as Record<string, unknown>).defaultMode : undefined;
  return isPermissionMode(mode) ? mode : undefined;
}

/** Sets / removes `permissions.defaultMode`, keeping every other key. */
export function writeDefaultMode(mode: PermissionMode | undefined, file = claudeSettingsPath()): void {
  updateSettingsFile(file, (obj) => {
    const perms =
      obj.permissions && typeof obj.permissions === "object" && !Array.isArray(obj.permissions)
        ? { ...(obj.permissions as Record<string, unknown>) }
        : {};
    if (mode) perms.defaultMode = mode;
    else delete perms.defaultMode;
    if (Object.keys(perms).length) obj.permissions = perms;
    else delete obj.permissions;
  });
}

// ------------------------------------------------- raw settings.json editor

export interface SettingsFileText {
  path: string;
  /** The file as it is on disk ("" when missing). */
  text: string;
  exists: boolean;
  /** Last change time, sent back on save to catch edits made meanwhile. */
  mtimeMs?: number;
  /** The file does not parse as a JSON object (shown, never overwritten by other writes). */
  parseError?: string;
}

/** The raw file for the editor (with its parse error, if any). */
export function readSettingsText(file = claudeSettingsPath()): SettingsFileText {
  let text: string;
  let mtimeMs: number;
  try {
    text = fs.readFileSync(file, "utf8");
    mtimeMs = fs.statSync(file).mtimeMs;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { path: file, text: "", exists: false };
    throw err;
  }
  let parseError: string | undefined;
  if (text.trim()) {
    try {
      parseSettingsText(text);
    } catch (err) {
      parseError = err instanceof Error ? err.message : String(err);
    }
  }
  return { path: file, text, exists: true, mtimeMs, ...(parseError ? { parseError } : {}) };
}

/** The editor's text as a settings object; not JSON / not an object → throws with why. */
export function parseSettingsText(text: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`Not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("settings.json must be a JSON object ({ … })");
  }
  return parsed as Record<string, unknown>;
}

/** The file changed on disk since the editor loaded it. */
export class SettingsChangedError extends Error {
  constructor(file: string) {
    super(`${file} changed on disk since it was loaded. Reload it, then edit again.`);
    this.name = "SettingsChangedError";
  }
}

/**
 * Saves the editor's text: it must be a JSON object (else throws, nothing
 * written). `expectedMtimeMs` = the mtime the editor loaded (undefined =
 * the file did not exist): a different one on disk → SettingsChangedError.
 * Written atomically, as typed (formatting kept), with a final newline.
 */
export function writeSettingsText(
  text: string,
  expectedMtimeMs: number | undefined,
  file = claudeSettingsPath()
): SettingsFileText {
  parseSettingsText(text);
  let current: number | undefined;
  try {
    current = fs.statSync(file).mtimeMs;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  if (current !== expectedMtimeMs) throw new SettingsChangedError(file);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeFileAtomic.sync(file, text.endsWith("\n") ? text : text + "\n");
  return readSettingsText(file);
}
