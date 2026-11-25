/**
 * Real per-message times for transcript-rebuilt activity cards.
 *
 * `getSessionMessages` drops the `timestamp` every SDK JSONL line carries,
 * so cards rebuilt on session open would all show the page-load time. This
 * reads the session's JSONL once (uuid → timestamp) and stamps the
 * messages before `transcriptToActivities` maps them.
 */

import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

/** uuid → ISO timestamp for every JSONL line that has both. Bad lines are skipped. */
export function parseTranscriptTimestamps(jsonl: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of jsonl.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line) as { uuid?: unknown; timestamp?: unknown };
      if (typeof entry.uuid === "string" && typeof entry.timestamp === "string") {
        out.set(entry.uuid, entry.timestamp);
      }
    } catch {
      // partial / non-JSON line (e.g. mid-write): no timestamp for it
    }
  }
  return out;
}

/** Copies of `messages` with `timestamp` set from the map (by uuid) where known. */
export function withTranscriptTimestamps<T extends { uuid?: string; timestamp?: string }>(
  messages: T[],
  timestamps: Map<string, string>
): T[] {
  if (timestamps.size === 0) return messages;
  return messages.map((m) => {
    const ts = m.uuid ? timestamps.get(m.uuid) : undefined;
    return ts && !m.timestamp ? { ...m, timestamp: ts } : m;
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
export async function readTranscriptTimestamps(sessionId: string): Promise<Map<string, string>> {
  const found = await statTranscript(sessionId);
  if (!found) return new Map();
  try {
    return parseTranscriptTimestamps(await fs.readFile(found.file, "utf8"));
  } catch {
    return new Map();
  }
}
