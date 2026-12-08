/**
 * Agent Layer: per-session text-box history file.
 *
 *   <workspace>/.claude/web-agent/canvas/<sessionDir>/history.json
 *   { "entries": ["oldest", …, "newest"] }
 *
 * ONE list per session, shared by the canvas reply fields (main + boxes),
 * the welcome box and every Activity composer. It sits in the session's
 * canvas folder, one level above the agent dirs: the canvas watcher only
 * reacts to `canvas/<session>/<agent>/<file>`, so writing it never reloads
 * a page, and deleting the session (engine.deleteSession removes the whole
 * session canvas folder) removes it too.
 *
 * Appends to one file run one after another (read-modify-write never
 * loses a send) and write through write-file-atomic (temp + rename). It
 * has no Windows retry: a rename refused while another process (antivirus,
 * indexer) holds the file — EPERM / EBUSY / EACCES — is retried briefly here.
 */

import fs from "fs";
import path from "path";
import writeFileAtomic from "write-file-atomic";
import { sessionCanvasRoot } from "./canvas-files";
import { inputHistory } from "@/shared/input-history";

export const HISTORY_FILE = "history.json";

const RETRY_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const RETRY_DELAYS_MS = [20, 50, 100, 200, 400];

export function historyFilePath(workspacePath: string, sessionId: string): string {
  return path.join(sessionCanvasRoot(workspacePath, sessionId), HISTORY_FILE);
}

/** The session's list (oldest first). Missing or unreadable file = empty. */
export function readInputHistory(workspacePath: string, sessionId: string): string[] {
  let raw: string;
  try {
    raw = fs.readFileSync(historyFilePath(workspacePath, sessionId), "utf8");
  } catch {
    return [];
  }
  try {
    return inputHistory.normalizeList(JSON.parse(raw));
  } catch {
    return []; // hand-broken JSON: start over on the next send
  }
}

async function writeWithRetry(file: string, content: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await writeFileAtomic(file, content);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? "";
      if (!RETRY_CODES.has(code) || attempt >= RETRY_DELAYS_MS.length) throw err;
      await new Promise((r) => setTimeout(r, RETRY_DELAYS_MS[attempt]));
    }
  }
}

const globalForHistory = globalThis as unknown as { __webAgentHistoryQueues?: Map<string, Promise<unknown>> };
/** history.json path → the latest append on it (appends run in order). */
const queues = globalForHistory.__webAgentHistoryQueues ?? new Map<string, Promise<unknown>>();
globalForHistory.__webAgentHistoryQueues = queues;

/**
 * Records sent texts (in send order): trimmed, empty ones skipped, one
 * identical to the newest entry not added again, last 100 kept. Writes
 * only when the list changed. → the list now.
 */
export function appendInputHistory(workspacePath: string, sessionId: string, texts: readonly unknown[]): Promise<string[]> {
  const file = historyFilePath(workspacePath, sessionId);
  const run = async (): Promise<string[]> => {
    const before = readInputHistory(workspacePath, sessionId);
    const after = inputHistory.addEntries(before, texts);
    if (after.length === before.length && after.every((t, i) => t === before[i])) return before;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    await writeWithRetry(file, JSON.stringify({ entries: after }, null, 2) + "\n");
    return after;
  };
  const prev = queues.get(file) ?? Promise.resolve();
  const next = prev.then(run, run);
  const tail = next.catch(() => {});
  queues.set(file, tail);
  void tail.then(() => {
    if (queues.get(file) === tail) queues.delete(file);
  });
  return next;
}
