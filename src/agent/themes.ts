/**
 * Canvas themes: one folder per theme, skill-style.
 *
 *   <root>/themes/<id>/THEME.md     frontmatter (name, description, app) + ## Taste + ## Example
 *   <root>/themes/<id>/canvas.css   any CSS, loaded into every canvas page of the session (optional)
 *   <root>/themes/<id>/app.css      any CSS for the app chrome (needed when app: own)
 *
 * Roots, later wins on the same id:
 *   built-in  <app root>/themes/
 *   user      ~/.claude/web-agent/themes/   ($CLAUDE_CONFIG_DIR when set)
 *   project   <workspace>/.claude/web-agent/themes/
 *
 * A session's theme is SNAPSHOT into its sidecar when chosen (before the
 * first message), so it is locked for the session: editing or deleting the
 * folder later never changes a running session. Sessions without a
 * snapshot (created before themes existed) are Classic.
 *
 * A theme whose folder is broken is listed with its error (never silently
 * skipped) and cannot be picked.
 */

import fs from "fs";
import os from "os";
import path from "path";

export const CLASSIC_THEME_ID = "classic";
export const DEFAULT_THEME_ID = "studio";

export type ThemeSource = "builtin" | "user" | "project";
export type ThemeAppMode = "none" | "same" | "own";

export interface Theme {
  id: string;
  name: string;
  description: string;
  app: ThemeAppMode;
  source: ThemeSource;
  dir: string;
  /** Design rules for the agents' system prompt. */
  taste: string;
  /** Optional example (markdown, usually one fenced tsx block). */
  example?: string;
  canvasCss: string;
  appCss?: string;
}

/** A listed theme: either loaded, or broken with its error. */
export type ThemeEntry =
  | ({ ok: true } & Theme)
  | { ok: false; id: string; source: ThemeSource; dir: string; error: string };

/** What a session stores (sidecar): everything the agents and canvas need. */
export interface SessionThemeSnapshot {
  id: string;
  name: string;
  source: ThemeSource;
  taste: string;
  example?: string;
  canvasCss: string;
  /** CSS for the app chrome while this session is open (app: same/own; "" = none). */
  appCss: string;
}

const THEME_ID_RE = /^[a-z0-9][a-z0-9_-]*$/;

export function isValidThemeId(id: unknown): id is string {
  return typeof id === "string" && THEME_ID_RE.test(id);
}

export function builtinThemesDir(appRoot = process.cwd()): string {
  return path.join(appRoot, "themes");
}

export function userThemesDir(): string {
  const dir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
  return path.join(dir, "web-agent", "themes");
}

export function projectThemesDir(workspacePath: string): string {
  return path.join(workspacePath, ".claude", "web-agent", "themes");
}

export interface ThemeRoots {
  builtin: string;
  user: string;
  project?: string;
}

export function defaultThemeRoots(workspacePath?: string): ThemeRoots {
  return {
    builtin: builtinThemesDir(),
    user: userThemesDir(),
    ...(workspacePath ? { project: projectThemesDir(workspacePath) } : {}),
  };
}

// --------------------------------------------------------------- THEME.md

interface ParsedThemeMd {
  meta: Record<string, string>;
  sections: Record<string, string>;
}

/** Frontmatter (`key: value` lines, ` # comment` stripped) + `## Heading` sections. */
export function parseThemeMd(raw: string): ParsedThemeMd {
  const text = raw.replace(/^﻿/, "").replace(/\r\n/g, "\n");
  const meta: Record<string, string> = {};
  let body = text;
  const fm = /^---\n([\s\S]*?)\n---\n?/.exec(text);
  if (fm) {
    body = text.slice(fm[0].length);
    for (const line of fm[1].split("\n")) {
      const m = /^([A-Za-z][\w-]*)\s*:\s*(.*)$/.exec(line);
      if (!m) continue;
      let value = m[2].trim();
      if (/^(["']).*\1$/.test(value)) value = value.slice(1, -1);
      else value = value.replace(/\s+#.*$/, "").trim();
      meta[m[1].toLowerCase()] = value;
    }
  }

  const sections: Record<string, string> = {};
  // Split on level-2 headings outside fenced code blocks.
  let current: string | null = null;
  let buf: string[] = [];
  let inFence = false;
  const flush = () => {
    if (current !== null) sections[current] = buf.join("\n").trim();
  };
  for (const line of body.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    const h = !inFence ? /^##\s+(.+?)\s*$/.exec(line) : null;
    if (h) {
      flush();
      current = h[1].toLowerCase();
      buf = [];
    } else if (current !== null) {
      buf.push(line);
    }
  }
  flush();
  return { meta, sections };
}

function readOptional(file: string): string | undefined {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

/** Loads one theme folder; throws with a readable message when it is broken. */
export function loadThemeDir(dir: string, id: string, source: ThemeSource): Theme {
  const md = readOptional(path.join(dir, "THEME.md"));
  if (md === undefined) throw new Error("THEME.md is missing");
  const { meta, sections } = parseThemeMd(md);

  const taste = sections["taste"];
  if (!taste) throw new Error("THEME.md has no (or an empty) ## Taste section");

  const appRaw = (meta.app || "none").toLowerCase();
  if (appRaw !== "none" && appRaw !== "same" && appRaw !== "own") {
    throw new Error(`app: must be none, same or own (got "${meta.app}")`);
  }
  const app = appRaw as ThemeAppMode;

  const canvasCss = readOptional(path.join(dir, "canvas.css")) ?? "";
  const appCss = readOptional(path.join(dir, "app.css"));
  if (app === "own" && appCss === undefined) throw new Error("app: own needs an app.css file");

  return {
    id,
    name: meta.name || id,
    description: meta.description || "",
    app,
    source,
    dir,
    taste,
    ...(sections["example"] ? { example: sections["example"] } : {}),
    canvasCss,
    ...(appCss !== undefined ? { appCss } : {}),
  };
}

function listRoot(root: string | undefined, source: ThemeSource): ThemeEntry[] {
  if (!root) return [];
  let names: string[];
  try {
    names = fs
      .readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  return names.sort().map((name): ThemeEntry => {
    const dir = path.join(root, name);
    if (!isValidThemeId(name)) {
      return { ok: false, id: name, source, dir, error: "Folder name must be lowercase letters, digits, - or _" };
    }
    try {
      return { ok: true, ...loadThemeDir(dir, name, source) };
    } catch (err) {
      return { ok: false, id: name, source, dir, error: err instanceof Error ? err.message : String(err) };
    }
  });
}

/** Every theme visible from a workspace, ids unique (project > user > built-in), sorted by name. */
export function listThemes(roots: ThemeRoots): ThemeEntry[] {
  const byId = new Map<string, ThemeEntry>();
  for (const e of [
    ...listRoot(roots.builtin, "builtin"),
    ...listRoot(roots.user, "user"),
    ...listRoot(roots.project, "project"),
  ]) {
    byId.set(e.id, e);
  }
  const order = (e: ThemeEntry) => (e.id === CLASSIC_THEME_ID ? 0 : e.id === DEFAULT_THEME_ID ? 1 : 2);
  return [...byId.values()].sort((a, b) => order(a) - order(b) || a.id.localeCompare(b.id));
}

/** One theme by id, or an Error explaining why it cannot be used. */
export function resolveTheme(id: string, roots: ThemeRoots): Theme {
  const entry = listThemes(roots).find((e) => e.id === id);
  if (!entry) throw new Error(`Unknown theme "${id}"`);
  if (!entry.ok) throw new Error(`Theme "${id}" is broken: ${entry.error}`);
  const { ok: _ok, ...theme } = entry;
  return theme;
}

export function snapshotTheme(theme: Theme): SessionThemeSnapshot {
  return {
    id: theme.id,
    name: theme.name,
    source: theme.source,
    taste: theme.taste,
    ...(theme.example ? { example: theme.example } : {}),
    canvasCss: theme.canvasCss,
    appCss: appCssFor(theme),
  };
}

/** Sidecar → snapshot (null when absent/corrupt → the session is Classic). */
export function parseThemeSnapshot(raw: unknown): SessionThemeSnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  if (!isValidThemeId(o.id) || typeof o.name !== "string" || typeof o.taste !== "string") return null;
  const source: ThemeSource = o.source === "user" || o.source === "project" ? o.source : "builtin";
  return {
    id: o.id,
    name: o.name,
    source,
    taste: o.taste,
    ...(typeof o.example === "string" && o.example ? { example: o.example } : {}),
    canvasCss: typeof o.canvasCss === "string" ? o.canvasCss : "",
    appCss: typeof o.appCss === "string" ? o.appCss : "",
  };
}

/**
 * The theme a session runs with: its snapshot, or Classic (built-in) for
 * sessions created before themes existed. A missing built-in Classic is an
 * error, never replaced by something made up.
 */
export function sessionThemeOrClassic(
  snapshot: SessionThemeSnapshot | undefined,
  builtinRoot = builtinThemesDir()
): SessionThemeSnapshot {
  if (snapshot) return snapshot;
  return snapshotTheme(loadThemeDir(path.join(builtinRoot, CLASSIC_THEME_ID), CLASSIC_THEME_ID, "builtin"));
}

/**
 * The app chrome's CSS while a session is open. Read LIVE from the session
 * theme's folder (the app look is not part of the agents' prompt, so it need
 * not be frozen; sessions saved before app colours existed get them too).
 * Folder gone → the session's own snapshot copy.
 */
export function appCssForSession(
  snapshot: SessionThemeSnapshot | undefined,
  roots: ThemeRoots
): string {
  const id = snapshot?.id ?? CLASSIC_THEME_ID;
  try {
    return appCssFor(resolveTheme(id, roots));
  } catch (err) {
    if (snapshot) return snapshot.appCss;
    throw err;
  }
}

/** The CSS the app chrome loads while a session with this theme is open (same → canvas.css; none → nothing). */
export function appCssFor(theme: Theme): string {
  if (theme.app === "own") return theme.appCss ?? "";
  if (theme.app === "same") return theme.canvasCss;
  return "";
}
