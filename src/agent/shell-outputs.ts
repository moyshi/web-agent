/**
 * Agent Layer: background shell outputs — pure, per session.
 *
 * Terminal boxes (`<div data-canvas-shell="<task id>">`) show a background
 * shell's output live. Claude Code writes that output to a file and says
 * where in the tool result of the Bash / PowerShell call:
 *
 *   "Command running in background with ID: b21bbj2gl. Output is being
 *    written to: C:\…\tasks\b21bbj2gl.output. …"
 *
 * This tracker reads every SDK message of the main query and keeps, per
 * shell task id: the output file, the description, and the end status
 * (task_notification: status + "(exit code N)" in its summary).
 */

export type ShellStatus = "running" | "completed" | "failed" | "stopped";

export interface ShellInfo {
  taskId: string;
  outputFile?: string;
  description: string;
  status: ShellStatus;
  exitCode?: number;
}

/** Task ids Claude Code mints (letters + digits); anything else is never a file name. */
export const isValidShellTaskId = (id: string): boolean => /^[A-Za-z0-9_-]{1,64}$/.test(id);

const STARTED_RE = /background with ID:\s*([A-Za-z0-9_-]+)\.\s*Output is being written to:\s*(.+?\.output)/;
const EXIT_RE = /exit code (-?\d+)/i;

interface RawMessage {
  type?: string;
  subtype?: string;
  task_id?: string;
  task_type?: string;
  description?: string;
  status?: string;
  summary?: string;
  output_file?: string;
  patch?: { status?: string };
  message?: { content?: unknown };
}

type Block = { type?: string; text?: unknown; content?: unknown };

/** A tool result's text: a string, or its text blocks. */
function resultTexts(content: unknown): string[] {
  if (typeof content === "string") return [content];
  if (!Array.isArray(content)) return [];
  return content
    .filter((b): b is Block => !!b && typeof b === "object" && (b as Block).type === "text")
    .map((b) => b.text)
    .filter((t): t is string => typeof t === "string");
}

/**
 * The texts of a user message's tool_result blocks ONLY: the user's own
 * prompts, slide actions and box reports are user messages too, and any of
 * them could quote "…Output is being written to: <path>.output".
 */
function toolResultTexts(content: unknown): string[] {
  if (!Array.isArray(content)) return [];
  const out: string[] = [];
  for (const block of content) {
    if (block && typeof block === "object" && (block as Block).type === "tool_result") {
      out.push(...resultTexts((block as Block).content));
    }
  }
  return out;
}

const ENDED: Record<string, ShellStatus> = {
  completed: "completed",
  failed: "failed",
  killed: "stopped",
  stopped: "stopped",
};

export class ShellOutputs {
  private shells = new Map<string, ShellInfo>();

  private entry(taskId: string): ShellInfo {
    let s = this.shells.get(taskId);
    if (!s) {
      s = { taskId, description: "", status: "running" };
      this.shells.set(taskId, s);
    }
    return s;
  }

  /** Feeds one SDK message. Returns true when a shell's info changed. */
  public observe(raw: unknown): boolean {
    const msg = (raw ?? {}) as RawMessage;

    if (msg.type === "user") {
      let changed = false;
      for (const text of toolResultTexts(msg.message?.content)) {
        const m = STARTED_RE.exec(text);
        if (!m) continue;
        const s = this.entry(m[1]);
        if (s.outputFile !== m[2]) {
          s.outputFile = m[2];
          changed = true;
        }
      }
      return changed;
    }

    if (msg.type !== "system" || !msg.task_id) return false;

    if (msg.subtype === "task_started") {
      if (msg.task_type !== "local_bash") return false;
      const s = this.entry(msg.task_id);
      s.description = msg.description ?? s.description;
      return true;
    }

    const known = this.shells.get(msg.task_id);
    if (!known) return false;

    if (msg.subtype === "task_updated" && msg.patch?.status && ENDED[msg.patch.status]) {
      if (known.status !== "running") return false;
      known.status = ENDED[msg.patch.status];
      return true;
    }

    if (msg.subtype === "task_notification") {
      known.status = ENDED[msg.status ?? ""] ?? "completed";
      if (msg.output_file) known.outputFile = msg.output_file;
      const exit = EXIT_RE.exec(msg.summary ?? "");
      if (exit) {
        known.exitCode = Number(exit[1]);
        if (known.exitCode !== 0 && known.status === "completed") known.status = "failed";
      }
      return true;
    }
    return false;
  }

  public get(taskId: string): ShellInfo | undefined {
    const s = this.shells.get(taskId);
    return s ? { ...s } : undefined;
  }
}
