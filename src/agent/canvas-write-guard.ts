/**
 * Agent Layer: Canvas Write Guard
 *
 * Every agent can always write its OWN canvas dir
 * (`<workspace>/.claude/web-agent/canvas/<sessionDir>/<agentDir>/`) in every
 * permission mode, plan mode included, and even when a deny rule covers the
 * file tools. The canvas is the agent's only channel to the user.
 *
 * Live-tested SDK behavior this is built on:
 *  - plan mode: a PreToolUse "allow" is NOT enough; the SDK still calls
 *    canUseTool, and an allow from canUseTool goes through. So the allow
 *    lives in the permission broker.
 *  - a tool in `disallowedTools` is removed entirely, so no hook or
 *    canUseTool ever runs for it. A deny rule on a file tool is therefore
 *    enforced by a PreToolUse deny for non-canvas paths instead.
 *
 * Bash/PowerShell writes are deliberately NOT covered (user decision).
 */

import path from "path";
import { sessionCanvasRoot } from "./canvas-files";

/** File tools whose writes are auto-allowed inside the agent's own canvas dir. */
export const CANVAS_WRITE_TOOLS = ["Write", "Edit", "MultiEdit", "NotebookEdit"] as const;

const CANVAS_WRITE_TOOL_SET: ReadonlySet<string> = new Set(CANVAS_WRITE_TOOLS);

/** PreToolUse matcher for the canvas write tools. */
export const CANVAS_WRITE_TOOL_MATCHER = CANVAS_WRITE_TOOLS.join("|");

export function isCanvasWriteTool(toolName: string): boolean {
  return CANVAS_WRITE_TOOL_SET.has(toolName);
}

/** Absolute canvas dir of one agent (`main` or a box name). */
export function agentCanvasDir(workspacePath: string, sessionId: string, agentDir: string): string {
  return path.resolve(sessionCanvasRoot(workspacePath, sessionId), agentDir);
}

/** Where an agent may always write, plus the cwd its relative paths resolve against. */
export interface CanvasWriteScope {
  /** Absolute canvas dir of the agent. */
  canvasDir: string;
  /** The agent's cwd (relative tool paths resolve against it). */
  cwd: string;
}

function targetPath(toolName: string, input: Record<string, unknown> | undefined): string | undefined {
  if (!input) return undefined;
  const raw = toolName === "NotebookEdit" ? input.notebook_path : input.file_path;
  return typeof raw === "string" && raw.length > 0 ? raw : undefined;
}

function isInside(child: string, parent: string): boolean {
  const norm = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
  const rel = path.relative(norm(parent), norm(child));
  return rel.length > 0 && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/**
 * True when `toolName` is a canvas write tool and its target path resolves
 * strictly inside the agent's own canvas dir. `..` escapes, look-alike
 * siblings (`main-evil/`), other boxes and other sessions are all false.
 */
export function isOwnCanvasWrite(
  toolName: string,
  input: Record<string, unknown> | undefined,
  scope: CanvasWriteScope | undefined
): boolean {
  if (!scope || !isCanvasWriteTool(toolName)) return false;
  const target = targetPath(toolName, input);
  if (!target) return false;
  return isInside(path.resolve(scope.cwd, target), path.resolve(scope.canvasDir));
}
