/**
 * Agent Layer: Canvas File Resolution (GET /api/canvas/files/[...path])
 *
 * Serves the agent-authored canvas files of a session workspace:
 *
 *   /api/canvas/files/<sessionId>/<agentDir>/<rest...>
 *
 *      <sessionId>  — the engine canonicalizes it and looks the session up
 *                     in the SessionStore (memory first, then the
 *                     `.claude/web-agent/sessions/<id>.json` sidecar —
 *                     lazy-loaded, never fabricated). Unknown id → 404.
 *      <agentDir>   — "main" for the main agent, `<subagentId>` for
 *                     subagent canvas dirs (created lazily by the agent).
 *      <rest...>    — the file path inside
 *                     `<workspacePath>/.claude/web-agent/canvas/<sessionDir>/<agentDir>/`
 *                     (`<sessionDir>` = canvasSessionDir(sessionId)).
 *
 * The route handler resolves the session→workspace mapping server-side;
 * this module is the pure, unit-tested path/content-type half.
 *
 * Traversal guard: every segment is decoded, then rejected if it is empty,
 * ".", "..", malformed, or contains a separator, colon (drive / NTFS
 * stream) or NUL — and the final
 * resolved path must stay inside the agent canvas dir. `../` can never
 * escape: the route answers 404 (missing session) before the guard, and
 * the guard answers 404 for anything that would escape.
 */

import path from "path";

export const CANVAS_DIR_SEGMENTS = [".claude", "web-agent", "canvas"];

/**
 * Per-session canvas namespace: every session owns
 * `<workspace>/.claude/web-agent/canvas/<sessionDir>/<agentDir>/`, so two
 * sessions on one workspace never share (or overwrite) a canvas.
 * `<sessionDir>` is the session's id (stable: minted as a UUID, never adopted)
 * reduced to one safe segment.
 */
export function canvasSessionDir(sessionId: string): string {
  const safe = String(sessionId).replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 120);
  return safe.length > 0 ? safe : "_";
}

/** `<workspace>/.claude/web-agent/canvas/` — the watched root. */
export function canvasRoot(workspacePath: string): string {
  return path.resolve(workspacePath, ...CANVAS_DIR_SEGMENTS);
}

/** `<workspace>/.claude/web-agent/canvas/<sessionDir>/` — one session's canvases. */
export function sessionCanvasRoot(workspacePath: string, sessionId: string): string {
  return path.resolve(canvasRoot(workspacePath), canvasSessionDir(sessionId));
}

/** Workspace-relative canvas dir of one agent, forward slashes (for prompts). */
export function agentCanvasRelPath(sessionId: string, agentDir: string): string {
  return [...CANVAS_DIR_SEGMENTS, canvasSessionDir(sessionId), agentDir].join("/") + "/";
}

/** Content types for agent-authored canvas files (same-origin route). */
const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".cjs": "text/javascript; charset=utf-8",
  ".jsx": "text/plain; charset=utf-8",
  ".tsx": "text/plain; charset=utf-8",
  ".ts": "text/plain; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".jsonl": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".wasm": "application/wasm",
};

export function contentTypeFor(fileName: string): string {
  return CONTENT_TYPES[path.extname(fileName).toLowerCase()] ?? "application/octet-stream";
}

export type CanvasFileResult =
  | { ok: true; absPath: string; contentType: string }
  | { ok: false; status: 404; error: string };

function isUnsafeSegment(raw: string): boolean {
  if (!raw) return true;
  try {
    const decoded = decodeURIComponent(raw);
    if (decoded.length === 0) return true;
    if (decoded === "." || decoded === "..") return true;
    if (decoded.includes("/") || decoded.includes("\\")) return true;
    // Drive-relative paths ("C:") and NTFS alternate data streams ("a.txt:s").
    if (decoded.includes(":")) return true;
    if (decoded.includes("\u0000")) return true;
    return false;
  } catch {
    return true; // malformed percent-encoding
  }
}

/**
 * Resolves one canvas file request against a session workspace.
 * `agentDir` and `segments` are the raw URL path parts (still encoded).
 */
export function resolveCanvasFile(
  workspacePath: string,
  sessionId: string,
  agentDir: string,
  segments: string[]
): CanvasFileResult {
  if (isUnsafeSegment(agentDir)) {
    return { ok: false, status: 404, error: "Invalid canvas agent directory" };
  }
  if (segments.length === 0 || segments.some(isUnsafeSegment)) {
    return { ok: false, status: 404, error: "Invalid canvas file path" };
  }

  const agentRoot = path.resolve(sessionCanvasRoot(workspacePath, sessionId), decodeURIComponent(agentDir));
  let absPath = agentRoot;
  for (const seg of segments) {
    absPath = path.resolve(absPath, decodeURIComponent(seg));
  }

  // Traversal guard: the resolved path must stay inside the agent canvas dir.
  const prefixed = absPath === agentRoot || absPath.startsWith(agentRoot + path.sep);
  if (!prefixed) {
    return { ok: false, status: 404, error: "Canvas file escapes the agent canvas directory" };
  }

  return { ok: true, absPath, contentType: contentTypeFor(absPath) };
}

// The matching `<base href>` builder lives in src/renderer/iframe-document.ts
// (canvasFileBaseHref) — client-safe, no Node `path` import.