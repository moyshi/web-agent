/**
 * Watches Claude Code's transcripts (`$CLAUDE_CONFIG_DIR/projects/<project>/<id>.jsonl`)
 * so the session index sees changes made OUTSIDE this app — the `claude`
 * CLI resuming a web-agent session, a rename from the terminal.
 *
 * One recursive fs.watch on the projects root; events are debounced per
 * session id (a turn appends many lines) and handed on as just the id.
 * The watcher never keeps the process alive (unref) and never throws:
 * a missing root or a watch error is logged and the index keeps working
 * (it then only sees this app's own changes).
 */

import fs from "node:fs";
import path from "node:path";

const TRANSCRIPT = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

/** The session id of a changed file name (`<project>/<id>.jsonl`), or undefined. */
export function transcriptSessionId(filename: string | null | undefined): string | undefined {
  if (!filename) return undefined;
  return TRANSCRIPT.exec(path.basename(filename))?.[1];
}

/** Calls `onChange(id)` once per burst of writes to a session's transcript. Returns a stop function. */
export function watchTranscripts(
  root: string,
  onChange: (sessionId: string) => void,
  debounceMs = 400
): () => void {
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  let watcher: fs.FSWatcher;
  try {
    watcher = fs.watch(root, { recursive: true }, (_event, filename) => {
      const id = transcriptSessionId(filename);
      if (!id) return;
      clearTimeout(timers.get(id));
      const t = setTimeout(() => {
        timers.delete(id);
        onChange(id);
      }, debounceMs);
      t.unref?.();
      timers.set(id, t);
    });
  } catch (err) {
    console.warn(`[session-index] cannot watch ${root}; sessions changed outside the app show up after a restart`, err);
    return () => {};
  }
  watcher.unref?.();
  watcher.on("error", (err) => console.warn("[session-index] transcript watcher error", err));
  return () => {
    watcher.close();
    for (const t of timers.values()) clearTimeout(t);
    timers.clear();
  };
}
