/**
 * Line fields `getSessionMessages` drops, put back for transcript-rebuilt
 * activity cards:
 *  - `timestamp`: every SDK JSONL line carries one; without it rebuilt cards
 *    would all show the page-load time.
 *  - `error`: an API error the SDK saved as an assistant message
 *    ("authentication_failed", …); without it the rebuilt line is plain text
 *    instead of a red error line.
 * This reads the session's JSONL once (uuid → fields) and stamps the
 * messages before `transcriptToActivities` maps them.
 */

import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { EMPTY_QUEUE, parseTranscriptQueue, type TranscriptQueue } from "./transcript-queue";

export interface TranscriptLineMeta {
  timestamp?: string;
  error?: string;
}

/** uuid → timestamp / error for every JSONL line that has a uuid and either. Bad lines are skipped. */
export function parseTranscriptLines(jsonl: string): Map<string, TranscriptLineMeta> {
  const out = new Map<string, TranscriptLineMeta>();
  for (const line of jsonl.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line) as { uuid?: unknown; timestamp?: unknown; error?: unknown };
      if (typeof entry.uuid !== "string") continue;
      const meta: TranscriptLineMeta = {};
      if (typeof entry.timestamp === "string") meta.timestamp = entry.timestamp;
      if (typeof entry.error === "string" && entry.error) meta.error = entry.error;
      if (meta.timestamp !== undefined || meta.error !== undefined) out.set(entry.uuid, meta);
    } catch {
      // partial / non-JSON line (e.g. mid-write): nothing for it
    }
  }
  return out;
}

/** Copies of `messages` with `timestamp` / `error` set from the map (by uuid) where known and missing. */
export function withTranscriptLineMeta<T extends { uuid?: string; timestamp?: string; error?: unknown }>(
  messages: T[],
  lines: Map<string, TranscriptLineMeta>
): T[] {
  if (lines.size === 0) return messages;
  return messages.map((m) => {
    const meta = m.uuid ? lines.get(m.uuid) : undefined;
    if (!meta) return m;
    const out = { ...m };
    if (meta.timestamp && !m.timestamp) out.timestamp = meta.timestamp;
    if (meta.error && m.error === undefined) out.error = meta.error;
    return out;
  });
}

/** `$CLAUDE_CONFIG_DIR/projects` (default `~/.claude/projects`). */
export function projectsRoot(): string {
  return path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"), "projects");
}

/** Where each transcript was found (a session's file never moves between project dirs). */
const transcriptPaths = new Map<string, string>();

/** `<projects>/<any project>/<sessionId>.jsonl` and its mtime, or undefined when there is none. */
export async function statTranscript(sessionId: string): Promise<{ file: string; mtimeMs: number } | undefined> {
  if (!/^[\w-]+$/.test(sessionId)) return undefined;
  const known = transcriptPaths.get(sessionId);
  if (known) {
    try {
      return { file: known, mtimeMs: (await fs.stat(known)).mtimeMs };
    } catch {
      transcriptPaths.delete(sessionId); // deleted → look again
    }
  }
  const root = projectsRoot();
  let dirs: string[];
  try {
    dirs = (await fs.readdir(root, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    return undefined;
  }
  for (const dir of dirs) {
    const file = path.join(root, dir, `${sessionId}.jsonl`);
    try {
      const { mtimeMs } = await fs.stat(file);
      transcriptPaths.set(sessionId, file);
      return { file, mtimeMs };
    } catch {
      // not in this project dir
    }
  }
  return undefined;
}

/** Reads `<projects>/<any project>/<sessionId>.jsonl`; empty map when not found. */
export async function readTranscriptLines(sessionId: string): Promise<Map<string, TranscriptLineMeta>> {
  return (await readTranscriptIndex(sessionId)).lines;
}

/**
 * One read of the session's JSONL for what getSessionMessages drops: the
 * per-line fields (timestamp / error) and Claude Code's queue records
 * (transcript-queue.ts). Not found / unreadable → empty.
 */
export async function readTranscriptIndex(
  sessionId: string
): Promise<{ lines: Map<string, TranscriptLineMeta>; queue: TranscriptQueue }> {
  const found = await statTranscript(sessionId);
  if (!found) return { lines: new Map(), queue: EMPTY_QUEUE };
  try {
    const jsonl = await fs.readFile(found.file, "utf8");
    return { lines: parseTranscriptLines(jsonl), queue: parseTranscriptQueue(jsonl) };
  } catch {
    return { lines: new Map(), queue: EMPTY_QUEUE };
  }
}