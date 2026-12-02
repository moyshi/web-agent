/**
 * Agent Layer: live task list (state.json "tasks").
 *
 * The agent's own task list (TodoWrite, or TaskCreate / TaskUpdate /
 * TaskList) is mirrored by the HOST into the reserved state key "tasks" of
 * that agent's canvas, so a slide bound to it (useTasks / <TaskList /> /
 * canvas.state.tasks) updates live with no extra tool call.
 *
 *  - "tasks" is host-owned: page patches (canvas.setState) never write it.
 *  - "taskNotes" (task id or content → short line) is page-writable (the
 *    agent sets it through run_js); notes of tasks no longer in the list
 *    are dropped on every host write.
 *
 * Pure: TaskTracker turns SDK messages into the latest list; the engine
 * writes it (engine.setAgentTasks).
 */

import type { CanvasState } from "./canvas-state-file";

export const TASKS_KEY = "tasks";
export const TASK_NOTES_KEY = "taskNotes";

export type TaskStatus = "pending" | "in_progress" | "completed";

export interface TaskItem {
  /** Task tools only (TodoWrite items have no id). */
  id?: string;
  content: string;
  status: TaskStatus;
  activeForm?: string;
}

const STATUSES: readonly TaskStatus[] = ["pending", "in_progress", "completed"];

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v : undefined;
}

function status(v: unknown, fallback: TaskStatus = "pending"): TaskStatus {
  return STATUSES.includes(v as TaskStatus) ? (v as TaskStatus) : fallback;
}

/** TodoWrite input → the task list (malformed items skipped). Null when there is no todos array. */
export function normalizeTodoWrite(input: unknown): TaskItem[] | null {
  if (!isRecord(input) || !Array.isArray(input.todos)) return null;
  const out: TaskItem[] = [];
  for (const t of input.todos) {
    if (!isRecord(t)) continue;
    const content = str(t.content);
    if (!content) continue;
    const activeForm = str(t.activeForm);
    out.push({ content, status: status(t.status), ...(activeForm ? { activeForm } : {}) });
  }
  return out;
}

/** A list read back from state.json (anything malformed dropped). */
export function parseTaskList(value: unknown): TaskItem[] {
  if (!Array.isArray(value)) return [];
  const out: TaskItem[] = [];
  for (const t of value) {
    if (!isRecord(t)) continue;
    const content = str(t.content);
    if (!content) continue;
    const id = str(t.id);
    const activeForm = str(t.activeForm);
    out.push({ ...(id ? { id } : {}), content, status: status(t.status), ...(activeForm ? { activeForm } : {}) });
  }
  return out;
}

/** The id Claude Code gave a created task: structured result, else "Task #N" in the text. */
function createdTaskId(toolUseResult: unknown, content: unknown): string | undefined {
  if (isRecord(toolUseResult) && isRecord(toolUseResult.task)) {
    const id = toolUseResult.task.id;
    if (typeof id === "string" || typeof id === "number") return String(id);
  }
  const text =
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content.map((c) => (isRecord(c) && typeof c.text === "string" ? c.text : "")).join(" ")
        : "";
  const m = /#(\d+)/.exec(text);
  return m ? m[1] : undefined;
}

interface MessageLike {
  type?: string;
  parent_tool_use_id?: string | null;
  tool_use_result?: unknown;
  message?: { content?: unknown };
}

interface BlockLike {
  type?: string;
  id?: string;
  name?: string;
  input?: unknown;
  tool_use_id?: string;
  content?: unknown;
  is_error?: boolean;
}

function blocksOf(msg: MessageLike): BlockLike[] {
  const content = msg.message?.content;
  return Array.isArray(content) ? (content.filter(isRecord) as BlockLike[]) : [];
}

/**
 * One per agent query. `observe(msg)` returns the new full list when the
 * message changed it, else null. Only the agent's own messages count
 * (in-query sub-agents, parent_tool_use_id set, are ignored).
 *
 *  - TodoWrite tool_use      → the list is replaced by input.todos
 *  - TaskCreate tool_result  → appended (id from the result)
 *  - TaskUpdate tool_use     → status / subject / activeForm; "deleted" removes
 *  - TaskList tool_result    → re-synced from the structured result
 */
export class TaskTracker {
  private tasks: TaskItem[];
  /** TaskCreate tool_use id → its input, until the result brings the id. */
  private creating = new Map<string, { subject: string; activeForm?: string }>();
  private listing = new Set<string>();

  constructor(initial: TaskItem[] = []) {
    this.tasks = initial.map((t) => ({ ...t }));
  }

  get current(): TaskItem[] {
    return this.tasks.map((t) => ({ ...t }));
  }

  observe(raw: unknown): TaskItem[] | null {
    if (!isRecord(raw)) return null;
    const msg = raw as MessageLike;
    if (msg.parent_tool_use_id) return null;
    let changed = false;
    if (msg.type === "assistant") {
      for (const b of blocksOf(msg)) {
        if (b.type !== "tool_use") continue;
        if (this.onToolUse(b)) changed = true;
      }
    } else if (msg.type === "user") {
      for (const b of blocksOf(msg)) {
        if (b.type !== "tool_result" || !b.tool_use_id) continue;
        if (this.onToolResult(b, msg.tool_use_result)) changed = true;
      }
    }
    return changed ? this.current : null;
  }

  private onToolUse(b: BlockLike): boolean {
    const input = isRecord(b.input) ? b.input : {};
    switch (b.name) {
      case "TodoWrite": {
        const list = normalizeTodoWrite(input);
        if (!list) return false;
        this.tasks = list;
        return true;
      }
      case "TaskCreate": {
        const subject = str(input.subject);
        if (b.id && subject) this.creating.set(b.id, { subject, activeForm: str(input.activeForm) });
        return false;
      }
      case "TaskUpdate": {
        const id = input.taskId === undefined ? undefined : String(input.taskId);
        if (!id) return false;
        const at = this.tasks.findIndex((t) => t.id === id);
        if (input.status === "deleted") {
          if (at < 0) return false;
          this.tasks.splice(at, 1);
          return true;
        }
        const prev = at >= 0 ? this.tasks[at] : { id, content: `Task ${id}`, status: "pending" as TaskStatus };
        const activeForm = str(input.activeForm) ?? prev.activeForm;
        const next: TaskItem = {
          id,
          content: str(input.subject) ?? prev.content,
          status: status(input.status, prev.status),
          ...(activeForm ? { activeForm } : {}),
        };
        if (at >= 0) this.tasks[at] = next;
        else this.tasks.push(next);
        return true;
      }
      case "TaskList":
        if (b.id) this.listing.add(b.id);
        return false;
      default:
        return false;
    }
  }

  private onToolResult(b: BlockLike, toolUseResult: unknown): boolean {
    const id = b.tool_use_id!;
    const created = this.creating.get(id);
    if (created) {
      this.creating.delete(id);
      if (b.is_error) return false;
      const taskId = createdTaskId(toolUseResult, b.content) ?? `${this.tasks.length + 1}`;
      if (this.tasks.some((t) => t.id === taskId)) return false;
      this.tasks.push({
        id: taskId,
        content: created.subject,
        status: "pending",
        ...(created.activeForm ? { activeForm: created.activeForm } : {}),
      });
      return true;
    }
    if (this.listing.delete(id)) {
      if (b.is_error || !isRecord(toolUseResult) || !Array.isArray(toolUseResult.tasks)) return false;
      const known = new Map(this.tasks.filter((t) => t.id).map((t) => [t.id!, t]));
      const next: TaskItem[] = [];
      for (const t of toolUseResult.tasks) {
        if (!isRecord(t) || (typeof t.id !== "string" && typeof t.id !== "number")) continue;
        const tid = String(t.id);
        const content = str(t.subject) ?? known.get(tid)?.content;
        if (!content) continue;
        const activeForm = known.get(tid)?.activeForm;
        next.push({ id: tid, content, status: status(t.status), ...(activeForm ? { activeForm } : {}) });
      }
      this.tasks = next;
      return true;
    }
    return false;
  }
}

/** Key a note is stored under: the task id (Task tools) or its content (TodoWrite). */
export function taskNoteKey(t: TaskItem): string {
  return t.id ?? t.content;
}

/**
 * The state patch of a host task write: the new list, and the notes of
 * tasks still in it (null removes the key when none are left).
 */
export function tasksStatePatch(state: CanvasState, tasks: TaskItem[]): CanvasState {
  const patch: CanvasState = { [TASKS_KEY]: tasks };
  const notes = state[TASK_NOTES_KEY];
  if (isRecord(notes)) {
    const keep = new Set<string>();
    for (const t of tasks) {
      keep.add(taskNoteKey(t));
      keep.add(t.content);
    }
    const kept: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(notes)) if (keep.has(k)) kept[k] = v;
    const keys = Object.keys(kept);
    if (keys.length !== Object.keys(notes).length) patch[TASK_NOTES_KEY] = keys.length > 0 ? kept : null;
  }
  return patch;
}

/** A page patch without the host-owned keys; `dropped` lists what was removed. */
export function withoutHostKeys(patch: CanvasState): { patch: CanvasState; dropped: string[] } {
  if (!(TASKS_KEY in patch)) return { patch, dropped: [] };
  const { [TASKS_KEY]: _tasks, ...rest } = patch;
  return { patch: rest, dropped: [TASKS_KEY] };
}
