/**
 * Agent Layer: Canvas Turn Tracker (canvas-only channel)
 *
 * The user reads only the canvas, so every turn must end with the canvas
 * showing its outcome. Per (session, agent dir — "main" or a box name)
 * this tracks:
 *   - whether a VALID save happened since the agent's last user input
 *     (a user message, a steer, a box task or box input)
 *   - the error of the latest save if it was rejected (cleared by the
 *     next valid save)
 *
 * Read by the SDK Stop hook (block once when the canvas is stale or the
 * last save was rejected) and by run_js (a rejected save is reported to
 * the agent instead of silently leaving the old slide up). Pure state, no
 * I/O — the Engine feeds it from the watcher callbacks.
 */

export interface CanvasTurnState {
  /** A valid save happened since the last user input. */
  saved: boolean;
  /** "Canvas save rejected: …" when the latest save was invalid. */
  rejected?: string;
}

interface Entry {
  saved: boolean;
  rejected?: string;
  /** Date.now() of the last user input (a later file write is this turn's save). */
  inputAt?: number;
}

export class CanvasTurnTracker {
  private entries = new Map<string, Entry>();

  private key(sessionId: string, agentDir: string): string {
    return `${sessionId}\u0000${agentDir}`;
  }

  private entry(sessionId: string, agentDir: string): Entry {
    const k = this.key(sessionId, agentDir);
    let e = this.entries.get(k);
    if (!e) {
      e = { saved: false };
      this.entries.set(k, e);
    }
    return e;
  }

  /** New user input reached the agent: its canvas must be re-rendered. */
  markInput(sessionId: string, agentDir: string, now: number = Date.now()): void {
    const e = this.entry(sessionId, agentDir);
    e.saved = false;
    e.inputAt = now;
  }

  /** When the agent's last input arrived (undefined = none yet). */
  inputAt(sessionId: string, agentDir: string): number | undefined {
    return this.entries.get(this.key(sessionId, agentDir))?.inputAt;
  }

  /** The watcher accepted a save. */
  markSaved(sessionId: string, agentDir: string): void {
    const e = this.entry(sessionId, agentDir);
    e.saved = true;
    e.rejected = undefined;
  }

  /** The watcher rejected a save; the previous good slide stays up. */
  markRejected(sessionId: string, agentDir: string, error: string): void {
    this.entry(sessionId, agentDir).rejected = `Canvas save rejected: ${error}`;
  }

  state(sessionId: string, agentDir: string): CanvasTurnState {
    const e = this.entries.get(this.key(sessionId, agentDir));
    return e ? { saved: e.saved, ...(e.rejected ? { rejected: e.rejected } : {}) } : { saved: false };
  }

  /** Forget a session (delete). */
  clearSession(sessionId: string): void {
    const prefix = `${sessionId}\u0000`;
    for (const k of [...this.entries.keys()]) if (k.startsWith(prefix)) this.entries.delete(k);
  }
}

/** Stop-hook reasons (shown to the agent when it tries to end a stale turn). */
export const STOP_REASON_NOT_RENDERED =
  "The canvas hasn't changed since the user's last message, so they haven't seen this turn's outcome. Render it on the canvas, then end the turn.";

export function stopReasonRejected(rejected: string): string {
  return `${rejected}. The user still sees the previous slide. Fix the file and save again.`;
}
