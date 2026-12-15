/**
 * The connection settings (API key, gateway token, base URL): where each
 * value comes from, which one wins, and the env the agent + probes run with.
 *
 * They live where Claude Code keeps them: the `env` block of a settings.json
 * level. The order is Claude Code's own (checked in the CLI 0.3.317: each
 * enabled settings source's `env` block is `Object.assign`ed over
 * `process.env` at start-up, user → project → local), highest first:
 *
 *   1. settings.json "env": local > project > user (project / local are
 *      read from the current project's folder, like Claude Code reads them
 *      from its cwd)
 *   2. a real process env var (set before `web-agent` was started)
 *
 * The Settings page edits each level's `env` block (read-modify-write,
 * every other key kept, a broken file never overwritten).
 * Probes run with `settingSources: []`, so the CLI would NOT apply the
 * settings.json env there: `connectionEnv()` applies it itself, so the auth
 * check and the model list see exactly what a turn sees.
 *
 * Secrets are never sent to the browser in full: `maskSecret()`.
 */

import fs from "fs";
import type { Env } from "./app-paths";
import { updateSettingsFile } from "./claude-settings";
import { SETTINGS_LEVELS, folderKey, settingsLevelPath, type SettingsLevel } from "./settings-levels";

export const CONNECTION_KEYS = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL"] as const;
export type ConnectionKey = (typeof CONNECTION_KEYS)[number];

/** Keys whose value is a secret (masked in every answer). */
export const SECRET_KEYS: ReadonlySet<ConnectionKey> = new Set(["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"]);

export function isConnectionKey(key: string): key is ConnectionKey {
  return (CONNECTION_KEYS as readonly string[]).includes(key);
}

/** Where a value comes from. */
export type SettingsSource = `settings:${SettingsLevel}`;
export type ConnectionSource = SettingsSource | "env";

/** One settings.json file's `env` block. */
export interface SettingsEnv {
  source: SettingsSource;
  file: string;
  /** The project folder (project / local levels). */
  folder?: string;
  env: Env;
}

/** Highest first. */
const SOURCE_ORDER: ConnectionSource[] = ["settings:local", "settings:project", "settings:user", "env"];

/** "sk-ant-api03-…a1b2": enough to recognise a key, never enough to use it. */
export function maskSecret(value: string): string {
  const v = value.trim();
  if (v.length <= 12) return "•".repeat(Math.max(4, Math.min(v.length, 8)));
  const dash = v.lastIndexOf("-", 14);
  const head = dash >= 3 ? v.slice(0, dash + 1) : v.slice(0, 4);
  return `${head}…${v.slice(-4)}`;
}

/** What the page shows for a value: masked when the key is a secret. */
export function displayValue(key: ConnectionKey, value: string): string {
  return SECRET_KEYS.has(key) ? maskSecret(value) : value;
}

function nonEmpty(value: string | undefined): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** A value from one place, as the page sees it. */
export interface SourcedValue {
  source: ConnectionSource;
  /** Masked for secrets. */
  display: string;
  /** settings.json file it was read from. */
  file?: string;
  /** The project folder of a project / local settings.json. */
  folder?: string;
}

export interface ConnectionField {
  key: ConnectionKey;
  secret: boolean;
  /** Every place that holds a value, highest first. */
  values: SourcedValue[];
  /** The place that wins (absent = no value anywhere). */
  winner?: ConnectionSource;
}

/** Pure: every connection key with its sources and winner. */
export function resolveConnection(env: Env, settingsEnvs: SettingsEnv[]): ConnectionField[] {
  return CONNECTION_KEYS.map((key) => {
    const found = new Map<ConnectionSource, SourcedValue>();
    for (const s of settingsEnvs) {
      const v = nonEmpty(s.env[key]);
      if (v) {
        found.set(s.source, {
          source: s.source,
          display: displayValue(key, v),
          file: s.file,
          ...(s.folder ? { folder: s.folder } : {}),
        });
      }
    }
    const fromEnv = nonEmpty(env[key]);
    if (fromEnv) found.set("env", { source: "env", display: displayValue(key, fromEnv) });
    const values = SOURCE_ORDER.flatMap((s) => (found.has(s) ? [found.get(s)!] : []));
    const winner = values[0]?.source;
    return { key, secret: SECRET_KEYS.has(key), values, ...(winner ? { winner } : {}) };
  });
}

/**
 * Pure: the env the agent runs with: the real env with the settings.json
 * env entries on top (as Claude Code applies them, lowest level first).
 * Never mutates `env`.
 */
export function connectionEnv(env: Env, settingsEnvs: SettingsEnv[]): Env {
  const out: Env = { ...env };
  for (const s of [...settingsEnvs].sort((a, b) => SOURCE_ORDER.indexOf(b.source) - SOURCE_ORDER.indexOf(a.source))) {
    for (const key of CONNECTION_KEYS) {
      const v = nonEmpty(s.env[key]);
      if (v) out[key] = v;
    }
  }
  return out;
}

/** The `env` block of one settings file; missing / unparseable / no env → {}. */
export function readSettingsEnvBlock(file: string): Env {
  try {
    const obj = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return {};
    const env = (obj as { env?: unknown }).env;
    if (!env || typeof env !== "object" || Array.isArray(env)) return {};
    const out: Env = {};
    for (const [k, v] of Object.entries(env as Record<string, unknown>)) {
      if (typeof v === "string") out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

/** The connection values of one settings file's `env` block, masked (for the page). */
export function levelConnection(file: string): Partial<Record<ConnectionKey, string>> {
  const env = readSettingsEnvBlock(file);
  const out: Partial<Record<ConnectionKey, string>> = {};
  for (const key of CONNECTION_KEYS) {
    const v = nonEmpty(env[key]);
    if (v) out[key] = displayValue(key, v);
  }
  return out;
}

/**
 * The settings.json `env` blocks Claude Code reads for a session in
 * `folder` (its cwd): user (~/.claude/settings.json), project
 * (<folder>/.claude/settings.json) and local
 * (<folder>/.claude/settings.local.json). See settings-levels.ts.
 */
export function readSettingsEnvs(folder: string, env: Env = process.env): SettingsEnv[] {
  const seen = new Set<string>();
  const out: SettingsEnv[] = [];
  for (const level of SETTINGS_LEVELS) {
    const file = settingsLevelPath(level, folder, env);
    // A session in the home folder: project settings ARE the user settings.
    const key = folderKey(file);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      source: `settings:${level}`,
      file,
      ...(level === "user" ? {} : { folder }),
      env: readSettingsEnvBlock(file),
    });
  }
  return out;
}

export type ConnectionPatch = Partial<Record<ConnectionKey, string | null>>;

/**
 * Validates a client patch `{ KEY: "value" | null }` (null or "" = clear).
 * Unknown keys or wrong types throw (the route answers 400).
 */
export function parseConnectionPatch(body: unknown): ConnectionPatch {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("connection must be an object");
  const patch: ConnectionPatch = {};
  for (const [key, value] of Object.entries(body as Record<string, unknown>)) {
    if (!isConnectionKey(key)) throw new Error(`Unknown connection setting: ${key}`);
    if (value === null || value === "") patch[key] = null;
    else if (typeof value === "string") {
      const v = value.trim();
      if (!v) patch[key] = null;
      else if (v.length > 4096 || /\s/.test(v)) throw new Error(`${key} must be one line with no spaces`);
      else if (key === "ANTHROPIC_BASE_URL" && !/^https?:\/\/[^\s]+$/i.test(v)) {
        throw new Error("ANTHROPIC_BASE_URL must start with http:// or https://");
      } else patch[key] = v;
    } else throw new Error(`${key} must be a string or null`);
  }
  return patch;
}

/**
 * Pure: a settings object with a validated patch applied to its `env`
 * block (null removes the key; an env block left empty is removed; other
 * env entries and keys are kept). A non-object `env` throws.
 */
export function applyConnectionPatch(obj: Record<string, unknown>, patch: ConnectionPatch): Record<string, unknown> {
  const current = obj.env;
  if (current !== undefined && (!current || typeof current !== "object" || Array.isArray(current))) {
    throw new Error('The settings file\'s "env" is not an object: fix it in the editor first');
  }
  const env: Record<string, unknown> = { ...((current as Record<string, unknown> | undefined) ?? {}) };
  for (const key of CONNECTION_KEYS) {
    if (!(key in patch)) continue;
    const v = patch[key];
    if (v) env[key] = v;
    else delete env[key];
  }
  const next = { ...obj };
  if (Object.keys(env).length) next.env = env;
  else delete next.env;
  return next;
}

/**
 * Writes a validated patch into the `env` block of one settings.json
 * (read-modify-write; a missing file and its folder are created, a broken
 * file throws and is left as it is).
 */
export function writeConnectionEnv(patch: ConnectionPatch, file: string): void {
  updateSettingsFile(file, (obj) => {
    const next = applyConnectionPatch(obj, patch);
    for (const k of Object.keys(obj)) delete obj[k];
    Object.assign(obj, next);
  });
}
