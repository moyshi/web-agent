/**
 * Agent Layer: Canvas Watcher (live canvas, part ④)
 *
 * The agent's canvas lives on disk at
 *   <workspacePath>/.claude/web-agent/canvas/<sessionDir>/<agentDir>/
 * where <sessionDir> is the owning session's canvas namespace
 * (canvasSessionDir(sessionId) — sessions never share a canvas) and
 * <agentDir> is "main" for the main agent or a box name (created lazily
 * by the agent — watching the canvas ROOT recursively covers them as they
 * appear). Files directly under canvas/ or canvas/<sessionDir>/ (e.g.
 * pre-per-session `canvas/main/main.html`) are inert.
 *
 * Entry file: `main.html` or `main.tsx` — the extension decides html vs tsx.
 *
 * On save of ANY file in an agent dir (chokidar, ~150ms debounce per file):
 *   read entry → build node → validateComponentTree → onTree
 *   on missing/unreadable/invalid entry: onInvalid (the engine re-emits
 *   the LAST GOOD tree with `invalidSave`)
 *
 * chokidar evens out the platforms' file events (and merges an editor's
 * delete + re-create into one change); what noise is left (duplicate
 * events) is absorbed by the per-file debounce and a fingerprint skip: entry content + every sibling file's size/mtime
 * (tree.assets). A sibling save (styles.css) changes the stamps, so it
 * DOES re-emit with the same node id; the client diffs tree.assets and
 * re-fetches only a changed stylesheet, or reloads the iframe for any other
 * changed sibling (app.js, data.json …). The manager singleton uses the `globalFor*`
 * pattern so `next dev` hot-reload never double-instantiates watchers.
 */

import fs from "fs";
import path from "path";
import { watch, type FSWatcher } from "chokidar";
import { validateComponentTree, PROTOCOL_VERSION } from "@/protocol";
import type { ComponentTree, ComponentNode } from "@/protocol";
import { canvasRoot as canvasRootOf, sessionCanvasRoot } from "./canvas-files";
import { compileCanvasCss, compileCanvasTsx } from "./canvas-compiler";
import { STATE_FILE, isHostStateWrite, isStateTempFile, readCanvasStateFile } from "./canvas-state-file";

/** Debounce per changed file before re-reading the entry (ms). */
export const WATCH_DEBOUNCE_MS = 150;

export type CanvasEntryResult =
  | { ok: true; tree: ComponentTree }
  | { ok: false; error: string };

export interface CanvasWatcherHooks {
  /** Next tree revision for an agent dir (engine owns the counter). */
  nextRevision: (sessionDir: string, agentDir: string) => number;
  /** Validated entry tree read from disk (reason: "save"). */
  onTree: (sessionDir: string, agentDir: string, tree: ComponentTree) => void;
  /** Entry exists but failed validation — engine keeps the last good tree. */
  onInvalid: (sessionDir: string, agentDir: string, error: string) => void;
  /**
   * The entry was saved again with identical content (its mtime moved, the
   * fingerprint did not): nothing to re-render, but it IS a save.
   */
  onResaved?: (sessionDir: string, agentDir: string) => void;
}

/** The entry file names of an agent canvas dir; extension decides the kind. */
export const ENTRY_HTML = "main.html";
export const ENTRY_TSX = "main.tsx";

/**
 * Pure read + validate of one agent canvas dir's entry file
 * (`canvas/<canvasSessionDir(sessionId)>/<agentDir>/`).
 * `agentDir` must already be traversal-safe (single clean segment).
 */
export function buildCanvasEntryTree(
  workspacePath: string,
  sessionId: string,
  agentDir: string,
  revision: number
): CanvasEntryResult {
  const agentRoot = path.resolve(sessionCanvasRoot(workspacePath, sessionId), agentDir);
  const htmlPath = path.join(agentRoot, ENTRY_HTML);
  const tsxPath = path.join(agentRoot, ENTRY_TSX);

  let kind: "html" | "tsx";
  let entryPath: string;
  if (fs.existsSync(htmlPath)) {
    kind = "html";
    entryPath = htmlPath;
  } else if (fs.existsSync(tsxPath)) {
    kind = "tsx";
    entryPath = tsxPath;
  } else {
    return { ok: false, error: `No ${ENTRY_HTML} or ${ENTRY_TSX} in ${agentDir}` };
  }

  let content: string;
  try {
    content = fs.readFileSync(entryPath, "utf8");
  } catch (err) {
    return { ok: false, error: `Unreadable canvas entry (${entryPath}): ${err instanceof Error ? err.message : String(err)}` };
  }

  // Server-side compile: main.tsx → JS (esbuild); every class used in the
  // entry + sibling scripts/markup → Tailwind utilities on the kit theme.
  // A compile error rejects the save (the last good slide stays on screen).
  const css = compileCanvasCss([
    { content, extension: kind },
    ...siblingStyleSources(agentRoot),
  ]);
  if (!css.ok) return { ok: false, error: css.error };

  let root: ComponentNode;
  if (kind === "html") {
    root = {
      id: `canvas-file-${agentDir}-${ENTRY_HTML}`,
      kind: "html",
      title: `${agentDir}/${ENTRY_HTML}`,
      html: content,
      kitCss: css.css,
      style: { height: "100%", width: "100%" },
    };
  } else {
    const compiled = compileCanvasTsx(content, ENTRY_TSX);
    if (!compiled.ok) return { ok: false, error: compiled.error };
    root = {
      id: `canvas-file-${agentDir}-${ENTRY_TSX}`,
      kind: "tsx",
      title: `${agentDir}/${ENTRY_TSX}`,
      code: content,
      compiled: compiled.js,
      chunks: compiled.chunks,
      kitCss: css.css,
      style: { height: "100%", width: "100%" },
    };
  }

  // state.json (canvas.setState): the page starts with these values. A
  // broken file rejects the save like a compile error (the agent is told).
  const state = readCanvasStateFile(agentRoot);
  if (!state.ok) return { ok: false, error: state.error };
  if (Object.keys(state.state).length > 0) root.state = state.state;

  try {
    const tree = validateComponentTree({
      protocol: PROTOCOL_VERSION,
      revision,
      root,
      assets: canvasAssetStamps(agentRoot),
    });
    return { ok: true, tree };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Sibling files whose class names get Tailwind utilities (scripts + markup). */
const STYLE_SOURCE_EXTENSIONS = new Set([".js", ".mjs", ".jsx", ".html", ".htm"]);
const STYLE_SOURCE_MAX_BYTES = 512 * 1024;

/** Contents of the agent dir's top-level sibling scripts/markup (bounded). */
export function siblingStyleSources(agentRoot: string): { content: string; extension: string }[] {
  const sources: { content: string; extension: string }[] = [];
  let total = 0;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(agentRoot, { withFileTypes: true });
  } catch {
    return sources;
  }
  for (const entry of entries) {
    const ext = path.extname(entry.name).toLowerCase();
    if (!entry.isFile() || !STYLE_SOURCE_EXTENSIONS.has(ext)) continue;
    if (entry.name === ENTRY_HTML) continue;
    try {
      const full = path.join(agentRoot, entry.name);
      const size = fs.statSync(full).size;
      if (total + size > STYLE_SOURCE_MAX_BYTES) continue;
      total += size;
      sources.push({ content: fs.readFileSync(full, "utf8"), extension: ext.slice(1) });
    } catch {
      // vanished between readdir and read — noise
    }
  }
  return sources;
}

/**
 * Sibling-file stamps of an agent canvas dir: forward-slash path relative
 * to the dir → "size:mtimeMs". The entry files themselves are excluded
 * (their content rides in the tree). Bounded walk (depth 4, 500 files).
 */
export function canvasAssetStamps(agentRoot: string): Record<string, string> {
  const stamps: Record<string, string> = {};
  let count = 0;
  const walk = (dir: string, depth: number) => {
    if (depth > 4 || count > 500) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
        continue;
      }
      const rel = path.relative(agentRoot, full).split(path.sep).join("/");
      // Entry files ride in the tree; state.json rides in root.state.
      if (rel === ENTRY_HTML || rel === ENTRY_TSX || rel === STATE_FILE || isStateTempFile(rel)) continue;
      try {
        const st = fs.statSync(full);
        stamps[rel] = `${st.size}:${st.mtimeMs}`;
        count++;
      } catch {
        // vanished between readdir and stat — noise
      }
    }
  };
  walk(agentRoot, 0);
  return stamps;
}

/** mtime of the agent dir's entry file (main.html wins over main.tsx); undefined = none. */
function entryMtime(agentRoot: string): number | undefined {
  for (const name of [ENTRY_HTML, ENTRY_TSX]) {
    try {
      return fs.statSync(path.join(agentRoot, name)).mtimeMs;
    } catch {
      // absent — try the next entry kind
    }
  }
  return undefined;
}

/** Newest mtime of any file in an agent canvas dir (entry + siblings); 0 = empty/missing. */
function newestCanvasMtime(agentRoot: string): number {
  let newest = entryMtime(agentRoot) ?? 0;
  for (const stamp of Object.values(canvasAssetStamps(agentRoot))) {
    const mtime = Number(stamp.slice(stamp.indexOf(":") + 1));
    if (mtime > newest) newest = mtime;
  }
  return newest;
}

/**
 * A watcher's lifecycle — exactly one of:
 *   idle ──start ok──▶ watching ──fs error──▶ failed
 *     └──start threw──▶ failed        any ──stop──▶ stopped
 * `failed` = the fs watcher is gone (root deleted, network drive hiccup):
 * not running, so the manager starts a fresh one on the next ensureWatcher.
 * `stopped` is final.
 */
type WatcherPhase =
  | { kind: "idle" }
  | { kind: "watching"; fsWatcher: FSWatcher }
  | { kind: "failed" }
  | { kind: "stopped" };

/** canvas/<sessionDir>/<agentDir>/ + the asset walk's depth (canvasAssetStamps). */
const WATCH_DEPTH = 6;

/** One session's watcher: chokidar over the workspace canvas root. */
export class SessionCanvasWatcher {
  private phase: WatcherPhase = { kind: "idle" };
  private ready: Promise<void> = Promise.resolve();
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private lastEmittedContent = new Map<string, string>();
  /** Entry mtime at the last valid processing — tells a re-save from watcher noise. */
  private lastEntryMtime = new Map<string, number | undefined>();

  constructor(
    public readonly workspacePath: string,
    private readonly hooks: CanvasWatcherHooks
  ) {}

  private get stopped(): boolean {
    return this.phase.kind === "stopped";
  }

  /** Starts watching; creates the canvas root if absent (agents create it lazily). */
  public start(): void {
    if (this.phase.kind !== "idle") return;
    const root = canvasRootOf(this.workspacePath);
    try {
      fs.mkdirSync(root, { recursive: true });
    } catch {
      // Workspace may be read-only/unmounted: checked just below.
    }
    if (!fs.existsSync(root)) {
      // Canvas root unavailable — saves won't be seen; bootstrap still works.
      this.phase = { kind: "failed" };
      return;
    }
    const fsWatcher = watch(root, { ignoreInitial: true, depth: WATCH_DEPTH });
    fsWatcher.on("all", (event, filePath) => {
      if (event === "add" || event === "change" || event === "unlink") this.onFsEvent(filePath);
    });
    // A watcher error (dir deleted, network drive hiccup) ends it: it no
    // longer reports running, so the next ensureWatcher starts a new one.
    fsWatcher.on("error", () => {
      if (this.phase.kind !== "watching" || this.phase.fsWatcher !== fsWatcher) return;
      this.closeFsWatcher();
      this.phase = { kind: "failed" };
    });
    this.ready = new Promise((resolve) => fsWatcher.once("ready", () => resolve()));
    this.phase = { kind: "watching", fsWatcher };
  }

  /** Resolves once the watcher has scanned the canvas root and sees every save (tests). */
  public whenReady(): Promise<void> {
    return this.ready;
  }

  public stop(): void {
    this.closeFsWatcher();
    this.phase = { kind: "stopped" };
  }

  /** Closes the fs watcher and drops pending debounces (stop / failure). */
  private closeFsWatcher(): void {
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
    if (this.phase.kind === "watching") {
      this.phase.fsWatcher.close().catch(() => {
        // already closed
      });
    }
  }

  public isRunning(): boolean {
    return this.phase.kind === "watching";
  }

  /**
   * Re-reads an agent dir's entry immediately (bypasses the debounce).
   * Used by tests and by bootstrap refreshes.
   */
  public processAgentDir(sessionDir: string, agentDir: string): void {
    if (this.stopped) return;
    const dirKey = `${sessionDir}/${agentDir}`;
    const revision = this.hooks.nextRevision(sessionDir, agentDir);
    const result = buildCanvasEntryTree(this.workspacePath, sessionDir, agentDir, revision);
    if (!result.ok) {
      // A later re-save of the previous good content must re-emit.
      this.lastEmittedContent.delete(dirKey);
      this.hooks.onInvalid(sessionDir, agentDir, result.error);
      return;
    }
    // Identical fingerprint (entry kind + content + sibling stamps) = watcher noise.
    const root = result.tree.root as { kind: string; html?: string; code?: string; state?: unknown };
    const assets = result.tree.assets ?? {};
    const stamps = Object.keys(assets)
      .sort()
      .map((k) => `${k}:${assets[k]}`)
      .join("|");
    const entryKey = `${root.kind}\u0000${root.html ?? root.code ?? ""}\u0000${stamps}`;
    const contentKey = `${entryKey}\u0000${JSON.stringify(root.state ?? {})}`;
    const agentRoot = path.resolve(sessionCanvasRoot(this.workspacePath, sessionDir), agentDir);
    const mtime = entryMtime(agentRoot);
    const prevMtime = this.lastEntryMtime.get(dirKey);
    this.lastEntryMtime.set(dirKey, mtime);
    const last = this.lastEmittedContent.get(dirKey);
    // Only state.json differs and the host wrote it (task list / setState):
    // the page already has that state live — not a change to reload for.
    if (
      last !== undefined &&
      last !== contentKey &&
      last.startsWith(`${entryKey}\u0000`) &&
      isHostStateWrite(path.join(agentRoot, STATE_FILE))
    ) {
      this.lastEmittedContent.set(dirKey, contentKey);
      if (mtime !== prevMtime) this.hooks.onResaved?.(sessionDir, agentDir);
      return;
    }
    if (last === contentKey) {
      // Same mtime = duplicate fs event (noise). A moved mtime = the agent
      // saved the same content again: a save, with nothing to re-render.
      if (mtime !== prevMtime) this.hooks.onResaved?.(sessionDir, agentDir);
      return;
    }
    this.lastEmittedContent.set(dirKey, contentKey);
    this.hooks.onTree(sessionDir, agentDir, result.tree);
  }

  /**
   * Processes an agent dir's saves NOW instead of after the debounce (the
   * Stop hook must see a save the agent just made). Runs when a debounced
   * save of that dir is pending, or — the fs event may not even have
   * arrived yet — when a file in the dir is newer than `sinceMs` (the
   * agent's last input). Otherwise nothing changed and nothing is re-read.
   */
  public flush(sessionDir: string, agentDir: string, sinceMs?: number): void {
    if (this.stopped) return;
    const agentRoot = path.resolve(sessionCanvasRoot(this.workspacePath, sessionDir), agentDir);
    const prefix = agentRoot + path.sep;
    const stateFile = path.join(agentRoot, STATE_FILE);
    let pending = false;
    for (const [fileKey, timer] of this.timers) {
      if (!fileKey.startsWith(prefix)) continue;
      clearTimeout(timer);
      this.timers.delete(fileKey);
      // canvas.setState's own write: no reload, same as when its debounce fires.
      if (fileKey === stateFile && isHostStateWrite(fileKey)) continue;
      pending = true;
    }
    if (pending || (sinceMs !== undefined && newestCanvasMtime(agentRoot) >= sinceMs)) {
      this.processAgentDir(sessionDir, agentDir);
    }
  }

  private onFsEvent(filename: string): void {
    if (this.stopped) return;
    const root = canvasRootOf(this.workspacePath);
    const rel = path.relative(root, path.resolve(root, String(filename)));
    const parts = rel.split(/[\\/]+/).filter(Boolean);
    // canvas/<sessionDir>/<agentDir>/<file...> — anything shallower is inert.
    if (parts.length < 3) return;
    const [sessionDir, agentDir] = parts;
    if (!sessionDir || sessionDir === "." || sessionDir === "..") return;
    if (!agentDir || agentDir === "." || agentDir === "..") return;

    // The host's state.json temp files are never a change by themselves.
    const fileName = parts[parts.length - 1];
    if (isStateTempFile(fileName)) return;

    // Debounce per changed file: coalesce rapid rename+change bursts.
    const fileKey = path.resolve(root, rel);
    const existing = this.timers.get(fileKey);
    if (existing) {
      clearTimeout(existing);
    }
    const isStateFile = parts.length === 3 && fileName === STATE_FILE;
    const timer = setTimeout(() => {
      this.timers.delete(fileKey);
      // canvas.setState wrote it: the page already shows it — no reload.
      if (isStateFile && isHostStateWrite(fileKey)) return;
      this.processAgentDir(sessionDir, agentDir);
    }, WATCH_DEBOUNCE_MS);
    this.timers.set(fileKey, timer);
  }
}

/**
 * Manager singleton: one watcher per session key. Guarded by the
 * `globalFor*` pattern against `next dev` hot-reload double instantiation.
 */
const globalForWatcher = globalThis as unknown as {
  __webAgentCanvasWatchers?: Map<string, SessionCanvasWatcher>;
};

export const canvasWatcherManager = globalForWatcher.__webAgentCanvasWatchers ?? new Map<string, SessionCanvasWatcher>();
if (process.env.NODE_ENV !== "production") {
  globalForWatcher.__webAgentCanvasWatchers = canvasWatcherManager;
}

export const defaultCanvasWatcherManager = {
  /** Starts (or reuses) the watcher for a session key. */
  watch(sessionKey: string, workspacePath: string, hooks: CanvasWatcherHooks): SessionCanvasWatcher {
    const existing = canvasWatcherManager.get(sessionKey);
    if (existing && existing.isRunning()) {
      return existing;
    }
    // A failed (or stopped) watcher is replaced: finalize it first.
    existing?.stop();
    const watcher = new SessionCanvasWatcher(workspacePath, hooks);
    watcher.start();
    canvasWatcherManager.set(sessionKey, watcher);
    return watcher;
  },
  stop(sessionKey: string): void {
    const existing = canvasWatcherManager.get(sessionKey);
    if (existing) {
      existing.stop();
      canvasWatcherManager.delete(sessionKey);
    }
  },
};