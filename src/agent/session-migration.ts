/**
 * One-time copy of legacy session sidecars into the central sidecar dir.
 *
 * Before the npm package, sidecars lived per project:
 *   <project>/.claude/web-agent/sessions/<id>.json
 * Now they live in one place (session-store.ts sessionsDir):
 *   ~/.claude/web-agent/sessions/<id>.json
 * Without this copy, old sessions would vanish from the sidebar.
 *
 * Finding legacy dirs: a sidecar records its own workspacePath, but we have
 * to find the file first. Every web-agent session has a Claude Code
 * transcript, and the SDK's `listSessions()` (which the sidebar calls
 * anyway) reports each transcript's real `cwd`, read from the transcript
 * itself. So the candidate folders are: the launch folder + every distinct
 * `cwd` in Claude Code's session list (+ a session's cwd when it is opened
 * directly by URL). No decoding of ~/.claude/projects/<encoded-path> names
 * (that encoding is lossy: `-` stands for `\`, `/`, `:`, `.` and `-`).
 * A legacy dir whose sessions are not in Claude Code's list could not be
 * shown in the sidebar anyway.
 *
 * Rules:
 *  - COPY, never move or delete: legacy files stay where they are.
 *  - Central wins: an id that already has a central sidecar is skipped.
 *  - Corrupt/unreadable legacy files are logged and skipped.
 *  - Atomic writes (tmp + rename), like the store.
 *  - No rescans: after a scan the legacy dir and its mtime are recorded in
 *    `<central sessions dir>/../legacy-sessions-migrated.json`; a later
 *    call only stats the dir and skips it while the mtime is unchanged. A
 *    newer mtime (an older web-agent still running and writing there) is
 *    scanned again, so its new sessions show up too.
 *  - Never throws.
 */

import fs from "fs";
import path from "path";
import { parseSessionSidecar, sessionsDir } from "./session-store";

export interface MigrationResult {
  /** Legacy dirs scanned in this call. */
  scannedDirs: string[];
  /** Sidecars copied into the central dir. */
  copied: number;
  /** Ids skipped because a central sidecar already exists. */
  skippedExisting: number;
  /** Unreadable / corrupt legacy files. */
  skippedCorrupt: number;
}

export interface MigrationOptions {
  /** Central sidecar dir (default `~/.claude/web-agent/sessions/`). */
  centralDir?: string;
  /** Marker file listing the legacy dirs already scanned. */
  markerFile?: string;
}

/** `<project>/.claude/web-agent/sessions/`: where older versions kept sidecars. */
export function legacySessionsDir(projectDir: string): string {
  return path.join(projectDir, ".claude", "web-agent", "sessions");
}

/** Next to the central sessions dir: `~/.claude/web-agent/legacy-sessions-migrated.json`. */
export function migrationMarkerPath(centralDir: string = sessionsDir()): string {
  return path.join(path.dirname(centralDir), "legacy-sessions-migrated.json");
}

/** Comparable dir key (Windows paths are case-insensitive). */
function dirKey(dir: string): string {
  const resolved = path.resolve(dir);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** Marker: legacy dir key → the dir's mtime (ms) when it was last scanned. */
type Marker = Record<string, number>;

function readMarker(file: string): Marker {
  try {
    const obj = JSON.parse(fs.readFileSync(file, "utf8")) as { dirs?: unknown };
    const marker: Marker = {};
    if (obj.dirs && typeof obj.dirs === "object" && !Array.isArray(obj.dirs)) {
      for (const [k, v] of Object.entries(obj.dirs)) if (typeof v === "number") marker[k] = v;
    }
    return marker;
  } catch {
    return {};
  }
}

function writeAtomic(file: string, body: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, body, "utf8");
  fs.renameSync(tmp, file);
}

/**
 * Copies legacy sidecars from each candidate project folder's
 * `.claude/web-agent/sessions/` into the central dir. Cheap on repeat
 * calls: one stat per folder, plus one marker read.
 */
export function migrateLegacySidecars(
  projectDirs: Iterable<string | undefined>,
  options: MigrationOptions = {}
): MigrationResult {
  const centralDir = options.centralDir ?? sessionsDir();
  const markerFile = options.markerFile ?? migrationMarkerPath(centralDir);
  const result: MigrationResult = { scannedDirs: [], copied: 0, skippedExisting: 0, skippedCorrupt: 0 };
  const seen = new Set<string>();
  let marker: Marker | undefined;
  let markerChanged = false;

  try {
    for (const projectDir of projectDirs) {
      if (!projectDir) continue;
      const legacy = legacySessionsDir(projectDir);
      const key = dirKey(legacy);
      if (seen.has(key)) continue;
      seen.add(key);
      // The central dir itself is never a legacy dir (e.g. launched in ~).
      if (key === dirKey(centralDir)) continue;

      let mtime: number;
      try {
        mtime = fs.statSync(legacy).mtimeMs;
      } catch {
        continue; // no legacy dir in this folder
      }
      marker ??= readMarker(markerFile);
      // Unchanged since the last scan. A changed mtime (an older web-agent
      // still writing there) → rescan; central still wins, so that is safe.
      if (marker[key] === mtime) continue;

      let names: string[];
      try {
        names = fs.readdirSync(legacy).filter((n) => n.endsWith(".json"));
      } catch (err) {
        console.warn(`[session-migration] cannot read ${legacy}`, err);
        continue;
      }

      let failed = false;
      for (const name of names) {
        const target = path.join(centralDir, name);
        if (fs.existsSync(target)) {
          result.skippedExisting++;
          continue;
        }
        let raw: string;
        try {
          raw = fs.readFileSync(path.join(legacy, name), "utf8");
        } catch (err) {
          console.warn(`[session-migration] unreadable ${path.join(legacy, name)}`, err);
          result.skippedCorrupt++;
          continue;
        }
        const info = parseSessionSidecar(raw);
        if (!info || `${info.sessionId}.json` !== name) {
          console.warn(`[session-migration] skipping corrupt sidecar ${path.join(legacy, name)}`);
          result.skippedCorrupt++;
          continue;
        }
        try {
          // Copied verbatim: parseSessionSidecar settles fields on every load.
          writeAtomic(target, raw);
          result.copied++;
        } catch (err) {
          console.warn(`[session-migration] failed to copy ${path.join(legacy, name)}`, err);
          failed = true; // not recorded → retried on the next call
        }
      }

      result.scannedDirs.push(legacy);
      if (!failed) {
        marker[key] = mtime;
        markerChanged = true;
      }
    }
  } catch (err) {
    console.warn("[session-migration] migration stopped", err);
  }

  if (marker && markerChanged) {
    try {
      writeAtomic(markerFile, JSON.stringify({ dirs: marker }, null, 2));
    } catch (err) {
      console.warn("[session-migration] failed to write marker", err);
    }
  }

  if (result.copied || result.skippedCorrupt) {
    console.log(
      `[session-migration] copied ${result.copied} legacy session(s) from ${result.scannedDirs.length} dir(s)` +
        (result.skippedCorrupt ? `, skipped ${result.skippedCorrupt} corrupt` : "")
    );
  }
  return result;
}
