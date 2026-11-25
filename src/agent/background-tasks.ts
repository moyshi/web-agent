/**
 * Agent Layer: background-task counter — pure, per channel.
 *
 * Tracks the main query's running background (non-ambient) agent tasks, so
 * the channel machine keeps the query alive while they work (their
 * completion wakes the main agent).
 *
 * Box agents are NOT tracked here: a `canvas-box` spawn is intercepted and
 * run as its own query, so the box lifecycle lives in the runner
 * (its BoxRun) and in CanvasStateStore (startBox / endBox).
 */

export const CANVAS_BOX_AGENT = "canvas-box";

interface RawMessage {
  type?: string;
  subtype?: string;
  task_id?: string;
  is_backgrounded?: boolean;
  task_type?: string;
  ambient?: boolean;
  skip_transcript?: boolean;
  patch?: { status?: string; is_backgrounded?: boolean };
}

export class BackgroundTasks {
  /** running background (non-ambient) agent task ids */
  private running = new Set<string>();

  public observe(raw: unknown): void {
    const msg = (raw ?? {}) as RawMessage;
    if (msg.type !== "system" || !msg.task_id) return;

    if (msg.subtype === "task_started") {
      const isAgent = msg.task_type === undefined || msg.task_type === "local_agent";
      if (msg.is_backgrounded && isAgent && !msg.ambient && !msg.skip_transcript) {
        this.running.add(msg.task_id);
      }
      return;
    }

    if (msg.subtype === "task_updated" && msg.patch) {
      if (msg.patch.is_backgrounded === true) this.running.add(msg.task_id);
      const st = msg.patch.status;
      if (st === "completed" || st === "failed" || st === "killed") this.running.delete(msg.task_id);
      return;
    }

    if (msg.subtype === "task_notification") this.running.delete(msg.task_id);
  }

  /** True while any background agent task is still running. */
  public hasBackgroundWork(): boolean {
    return this.running.size > 0;
  }
}
