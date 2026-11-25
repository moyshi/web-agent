/**
 * The MAIN agent's working period (D7 floating-pill timer), recorded
 * server-side so a reloaded page shows the real elapsed time.
 *
 * Fed by Engine.setStatus with every APPLIED main-status transition (the
 * session-status machine already dropped duplicates and illegal ones):
 *  - running        → the period starts (or continues: a steered turn held
 *                     open across its first result, a steer, a wake from
 *                     background work keep the original start);
 *  - anything else  → the period ends (ready, completed, interrupted,
 *                     failed, background_work).
 * Box agents never write main statuses, so they never affect it.
 */
import { isWorking, type NativeSessionStatus } from "@/protocol";

export class WorkingPeriods {
  private since = new Map<string, string>();

  /**
   * Feeds one applied main-status transition; returns the period's start
   * (ISO) while working, undefined once it has ended.
   */
  observe(sessionId: string, status: NativeSessionStatus, now: number = Date.now()): string | undefined {
    if (!isWorking(status)) {
      this.since.delete(sessionId);
      return undefined;
    }
    let started = this.since.get(sessionId);
    if (!started) {
      started = new Date(now).toISOString();
      this.since.set(sessionId, started);
    }
    return started;
  }

  /** Start of the current period. */
  get(sessionId: string): string | undefined {
    return this.since.get(sessionId);
  }

  forget(sessionId: string): void {
    this.since.delete(sessionId);
  }
}
