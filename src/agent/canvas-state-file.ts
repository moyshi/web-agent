/**
 * Agent Layer: canvas state file (state.json next to the entry file).
 *
 * A canvas keeps live data in a JSON object that survives reloads: the
 * page changes it with `canvas.setState(patch)` (also from run_js), the
 * host merges the patch into `<agentDir>/state.json`, and every rebuild
 * (save, refresh, new tab, server restart) reads the file into the tree
 * (`root.state`) so the page starts with those values.
 *
 * Host writes must NOT reload the page that made them: every write is
 * recorded here (path → exact content) and the canvas watcher skips a
 * state.json event whose file content is a recorded host write. A write
 * goes to a temp file first (write-file-atomic); temp names are inert too.
 * An agent editing state.json by hand is a normal save (full reload).
 */

import fs from "fs";
import path from "path";
import writeFileAtomic from "write-file-atomic";

export const STATE_FILE = "state.json";

/** Cap of the serialized state (the tree's own 1 MB cap still applies). */
export const STATE_MAX_BYTES = 256 * 1024;

/** write-file-atomic's temp name: `state.json.<number>`, next to the file. */
const TEMP_NAME = /^state\.json\.\d+$/;
/** The temp name before write-file-atomic (a crash may have left one behind). */
const LEGACY_TEMP_PREFIX = ".state.json.tmp-";

export type CanvasState = Record<string, unknown>;

export type StateReadResult = { ok: true; state: CanvasState } | { ok: false; error: string };

/** True for the host's temp files (never a canvas change by themselves). */
export function isStateTempFile(name: string): boolean {
  const base = path.basename(name);
  return TEMP_NAME.test(base) || base.startsWith(LEGACY_TEMP_PREFIX);
}

function isPlainObject(v: unknown): v is CanvasState {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Reads `<agentRoot>/state.json`. Missing file = empty state. */
export function readCanvasStateFile(agentRoot: string): StateReadResult {
  const file = path.join(agentRoot, STATE_FILE);
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { ok: true, state: {} };
    return { ok: false, error: `${STATE_FILE}: unreadable (${err instanceof Error ? err.message : String(err)})` };
  }
  if (!raw.trim()) return { ok: true, state: {} };
  if (Buffer.byteLength(raw, "utf8") > STATE_MAX_BYTES) {
    return { ok: false, error: `${STATE_FILE}: larger than ${STATE_MAX_BYTES / 1024} KB` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return { ok: false, error: `${STATE_FILE}: invalid JSON (${err instanceof Error ? err.message : String(err)})` };
  }
  if (!isPlainObject(parsed)) return { ok: false, error: `${STATE_FILE}: must hold a JSON object ({"key": value})` };
  return { ok: true, state: parsed };
}

/**
 * Shallow merge of a patch: a key set to null (or undefined) is removed.
 * Pure; the inputs are not touched.
 */
export function mergeStatePatch(state: CanvasState, patch: CanvasState): CanvasState {
  const next: CanvasState = { ...state };
  for (const [key, value] of Object.entries(patch)) {
    if (value === null || value === undefined) delete next[key];
    else next[key] = value;
  }
  return next;
}

/** Validates an untrusted patch (POST body): a plain JSON object. */
export function parseStatePatch(input: unknown): { ok: true; patch: CanvasState } | { ok: false; error: string } {
  if (!isPlainObject(input)) return { ok: false, error: "patch must be a JSON object" };
  return { ok: true, patch: input };
}

// -------------------------------------------------------------- host writes

const globalForState = globalThis as unknown as { __webAgentStateHostWrites?: Map<string, string> };
/** Absolute state.json path → content of the host's latest write there. */
const hostWrites = globalForState.__webAgentStateHostWrites ?? new Map<string, string>();
globalForState.__webAgentStateHostWrites = hostWrites;

/**
 * Writes the whole state to `<agentRoot>/state.json` (write-file-atomic:
 * temp file, flushed, renamed) and records it as a host write. Throws when the state is too large or
 * the disk write fails.
 */
export function writeCanvasStateFile(agentRoot: string, state: CanvasState): void {
  const content = JSON.stringify(state, null, 2) + "\n";
  if (Buffer.byteLength(content, "utf8") > STATE_MAX_BYTES) {
    throw new Error(`state is larger than ${STATE_MAX_BYTES / 1024} KB`);
  }
  fs.mkdirSync(agentRoot, { recursive: true });
  const file = path.join(agentRoot, STATE_FILE);
  // Recorded BEFORE the write: the watcher's event may fire right away.
  hostWrites.set(path.resolve(file), content);
  writeFileAtomic.sync(file, content);
}

/**
 * True when `<file>` currently holds exactly the host's latest write there
 * (the watcher's state.json event is the host's own echo: no reload).
 */
export function isHostStateWrite(file: string): boolean {
  const recorded = hostWrites.get(path.resolve(file));
  if (recorded === undefined) return false;
  try {
    return fs.readFileSync(file, "utf8") === recorded;
  } catch {
    return false;
  }
}
