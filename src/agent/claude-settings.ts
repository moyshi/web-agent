/**
 * Remembered model + effort, stored where Claude Code keeps them: the user's
 * `~/.claude/settings.json` (`$CLAUDE_CONFIG_DIR/settings.json` when set),
 * keys `model` and `effortLevel` — the same keys `/model` and `/effort`
 * write, so the CLI and this app share one remembered choice.
 *
 * Writes are read-modify-write: every other key in the file is kept. An
 * unreadable / non-JSON settings file is an error (never clobbered).
 * Like Claude Code, `max` effort is session-only and never persisted, and
 * the "default" model row means "no `model` key".
 */

import fs from "fs";
import os from "os";
import path from "path";
import type { EffortLevel } from "@anthropic-ai/claude-agent-sdk";

export type { EffortLevel };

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

function readSettingsObject(file: string): Record<string, unknown> {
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
 */
export function startModelPrefs(
  env: Record<string, string | undefined> = process.env,
  file = claudeSettingsPath()
): ModelPrefs {
  const prefs = readModelPrefs(file);
  const envModel = env.ANTHROPIC_MODEL?.trim();
  return envModel ? { ...prefs, model: envModel } : prefs;
}

/** Remembers a model/effort pick (undefined = remove the key → Claude Code's default). */
export function writeModelPrefs(prefs: ModelPrefs, file = claudeSettingsPath()): void {
  const obj = readSettingsObject(file);
  if (prefs.model && prefs.model !== DEFAULT_MODEL_VALUE) obj.model = prefs.model;
  else delete obj.model;
  // `max` is session-only in Claude Code: it is applied, never persisted.
  if (prefs.effort && prefs.effort !== "max") obj.effortLevel = prefs.effort;
  else if (!prefs.effort) delete obj.effortLevel;

  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, file);
}
