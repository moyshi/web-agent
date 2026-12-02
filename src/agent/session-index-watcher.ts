/**
 * Watches Claude Code's transcripts (`$CLAUDE_CONFIG_DIR/projects/<project>/<id>.jsonl`)
 * so the session index sees changes made OUTSIDE this app — the `claude`
 * CLI resuming a web-agent session, a rename from the terminal.
 *
 * One chokidar watcher on the projects root (project dirs only, one level
 * down); events are debounced per session id (a turn appends many lines)
 * and handed on as just the id. The watcher never keeps the process alive
 * (persistent: false) and never throws: a missing root or a watch error is
 * logged and the index keeps working (it then only sees this app's own
 * changes).
 */

import fs from "node:fs";
import path from "node:path";
import { watch } from "chokidar";

const TRANSCRIPT = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

/** The session id of a changed file name (`<project>/<id>.jsonl`), or undefined. */
export function transcriptSessionId(filename: string | null | undefined): string | undefined {
  if (!filename) return undefined;
  return TRANSCRIPT.exec(path.basename(filename))?.[1];
}

/** A stop function; `ready` resolves once the first scan is done and every write is seen. */
export type StopWatching = (() => void) & { ready: Promise<void> };

/** Calls `onChange(id)` once per burst of writes to a session's transcript. Returns a stop function. */
export function watchTranscripts(
  root: string,
  onChange: (sessionId: string) => void,
  debounceMs = 400
): StopWatching {
  if (!fs.existsSync(root)) {
    console.warn(`[session-index] cannot watch ${root} (missing); sessions changed outside the app show up after a restart`);
    return Object.assign(() => {}, { ready: Promise.resolve() });
  }
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const watcher = watch(root, {
    ignoreInitial: true,
    persistent: false,
    // <project>/<id>.jsonl: one level down, nothing deeper (subagent dirs, tool results).
    depth: 1,
    ignored: (p, stats) => stats?.isFile() === true && !p.endsWith(".jsonl"),
  });
  watcher.on("all", (event, filePath) => {
    if (event !== "add" && event !== "change") return;
    const id = transcriptSessionId(filePath);
    if (!id) return;
    clearTimeout(timers.get(id));
    const t = setTimeout(() => {
      timers.delete(id);
      onChange(id);
    }, debounceMs);
    t.unref?.();
    timers.set(id, t);
  });
  watcher.on("error", (err) => console.warn("[session-index] transcript watcher error", err));
  const ready = new Promise<void>((resolve) => watcher.once("ready", () => resolve()));
  const stop = () => {
    watcher.close().catch(() => {});
    for (const t of timers.values()) clearTimeout(t);
    timers.clear();
  };
  return Object.assign(stop, { ready });
}
