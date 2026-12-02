/**
 * Agent Layer: background-task tracker — pure, per channel.
 *
 * Tracks EVERY running background task of the main query — sub-agents
 * (local_agent), shells started with run_in_background (local_bash),
 * monitors, workflows, MCP tasks … — so the channel machine keeps the query
 * open while they run (a finished task wakes the main agent; a new user
 * message starts a turn right away), and the page can list and stop them.
 *
 * Ambient / skip_transcript tasks (housekeeping, live-update watchers) are
 * not activity and are never counted. Foreground tasks are remembered (a
 * later task_updated can move one to the background) but not counted.
 *
 * Inputs: the edge events task_started / task_updated / task_notification,
 * and the level signal background_tasks_changed (REPLACE semantics) which
 * repairs a missed edge.
 *
 * Box agents are NOT tracked here: a `canvas-box` spawn is intercepted and
 * run as its own query, so the box lifecycle lives in the runner
 * (its BoxRun) and in CanvasStateStore (startBox / endBox).
 */

import type { BackgroundTaskPayload } from "@/protocol";

export const CANVAS_BOX_AGENT = "canvas-box";

interface RawMessage {
  type?: string;
  subtype?: string;
  task_id?: string;
  is_backgrounded?: boolean;
  task_type?: string;
  description?: string;
  ambient?: boolean;
  skip_transcript?: boolean;
  patch?: { status?: string; is_backgrounded?: boolean; description?: string };
  tasks?: Array<{ task_id?: string; task_type?: string; description?: string; ambient?: boolean }>;
}

const ENDED = new Set(["completed", "failed", "killed", "stopped"]);

/** task_type absent = an older CLI's agent task. */
const typeOf = (t: string | undefined): string => t ?? "local_agent";

export class BackgroundTasks {
  /** Running background tasks, in start order. */
  private running = new Map<string, BackgroundTaskPayload>();
  /** Every non-ambient task seen (foreground too), so a move to the background has its details. */
  private known = new Map<string, BackgroundTaskPayload>();

  constructor(private readonly now: () => number = Date.now) {}

  /** Feeds one SDK message. Returns true when the running list changed. */
  public observe(raw: unknown): boolean {
    const msg = (raw ?? {}) as RawMessage;
    if (msg.type !== "system") return false;

    if (msg.subtype === "background_tasks_changed" && Array.isArray(msg.tasks)) {
      const next = new Map<string, BackgroundTaskPayload>();
      for (const t of msg.tasks) {
        if (!t?.task_id || t.ambient) continue;
        const prev = this.running.get(t.task_id) ?? this.known.get(t.task_id);
        next.set(t.task_id, {
          taskId: t.task_id,
          taskType: typeOf(t.task_type ?? prev?.taskType),
          description: t.description || prev?.description || "",
          startedAt: prev?.startedAt ?? new Date(this.now()).toISOString(),
        });
      }
      return this.replace(next);
    }

    if (!msg.task_id) return false;

    if (msg.subtype === "task_started") {
      if (msg.ambient || msg.skip_transcript) return false;
      const task: BackgroundTaskPayload = {
        taskId: msg.task_id,
        taskType: typeOf(msg.task_type),
        description: msg.description ?? "",
        startedAt: new Date(this.now()).toISOString(),
      };
      this.known.set(msg.task_id, task);
      if (!msg.is_backgrounded || this.running.has(msg.task_id)) return false;
      this.running.set(msg.task_id, task);
      return true;
    }

    if (msg.subtype === "task_updated" && msg.patch) {
      let changed = false;
      const st = msg.patch.status;
      if (st && ENDED.has(st)) {
        this.known.delete(msg.task_id);
        return this.running.delete(msg.task_id);
      }
      if (msg.patch.is_backgrounded === true && !this.running.has(msg.task_id)) {
        const known = this.known.get(msg.task_id);
        if (known) {
          this.running.set(msg.task_id, known);
          changed = true;
        }
      }
      if (msg.patch.description) {
        const cur = this.running.get(msg.task_id);
        if (cur && cur.description !== msg.patch.description) {
          this.running.set(msg.task_id, { ...cur, description: msg.patch.description });
          changed = true;
        }
      }
      return changed;
    }

    if (msg.subtype === "task_notification") {
      this.known.delete(msg.task_id);
      return this.running.delete(msg.task_id);
    }
    return false;
  }

  private replace(next: Map<string, BackgroundTaskPayload>): boolean {
    const same =
      next.size === this.running.size &&
      [...next].every(([id, t]) => {
        const cur = this.running.get(id);
        return cur && cur.description === t.description && cur.taskType === t.taskType;
      });
    for (const [id, t] of next) this.known.set(id, t);
    this.running = next;
    return !same;
  }

  /** True while any background task is still running. */
  public hasBackgroundWork(): boolean {
    return this.running.size > 0;
  }

  /** The running background tasks (start order). */
  public list(): BackgroundTaskPayload[] {
    return [...this.running.values()];
  }

  public has(taskId: string): boolean {
    return this.running.has(taskId);
  }
}
