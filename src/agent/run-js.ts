/**
 * Agent Layer: run_js request broker.
 *
 * The run_js canvas tool sends code to the session's page (SSE
 * `canvas.run_js`, transient) and parks here until the page replies
 * (POST /api/canvas/run-js) or the timeout passes. The timeout covers
 * everything: waiting for the newest page generation to be ready +
 * running the code.
 */

import { randomUUID } from "crypto";
import type { RunJsResult } from "@/protocol";

/** Whole-request budget (page ready + run), per the spec. */
export const RUN_JS_TIMEOUT_MS = 10_000;

/** Cap of the code an agent may send (sanity bound, not a feature). */
export const RUN_JS_MAX_CODE_CHARS = 200_000;

interface PendingRun {
  sessionId: string;
  resolve: (result: RunJsResult) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** Normalizes whatever the page POSTed into a RunJsResult (never trusts the shape). */
export function normalizeRunJsResult(raw: unknown): RunJsResult {
  if (!raw || typeof raw !== "object") {
    return { ok: false, logs: [], error: "invalid run_js reply from the canvas" };
  }
  const r = raw as Record<string, unknown>;
  const logs = Array.isArray(r.logs) ? r.logs.map((l) => String(l)) : [];
  if (r.ok === true) {
    return { ok: true, result: r.result === undefined ? null : r.result, logs };
  }
  return { ok: false, logs, error: typeof r.error === "string" && r.error ? r.error : "unknown error" };
}

export class RunJsBroker {
  private pending = new Map<string, PendingRun>();

  constructor(private readonly timeoutMs: number = RUN_JS_TIMEOUT_MS) {}

  /**
   * Registers a request, hands its id to `publish` (which sends it to the
   * page) and resolves with its reply or {ok:false,error:"timed out"}.
   */
  public run(sessionId: string, publish: (requestId: string, timeoutMs: number) => void): Promise<RunJsResult> {
    const requestId = randomUUID();
    const result = new Promise<RunJsResult>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        resolve({ ok: false, logs: [], error: "timed out" });
      }, this.timeoutMs);
      this.pending.set(requestId, { sessionId, resolve, timer });
    });
    try {
      publish(requestId, this.timeoutMs);
    } catch (err) {
      this.settle(requestId, {
        ok: false,
        logs: [],
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return result;
  }

  /** The page replied → true; unknown/late/other-session → false. */
  public deliver(sessionId: string, requestId: string, raw: unknown): boolean {
    const p = this.pending.get(requestId);
    if (!p || p.sessionId !== sessionId) return false;
    return this.settle(requestId, normalizeRunJsResult(raw));
  }

  /** Session deleted / force-closed: every pending run fails now. */
  public cancelSession(sessionId: string, reason: string): number {
    let n = 0;
    for (const [id, p] of [...this.pending]) {
      if (p.sessionId !== sessionId) continue;
      if (this.settle(id, { ok: false, logs: [], error: reason })) n++;
    }
    return n;
  }

  public pendingCount(): number {
    return this.pending.size;
  }

  private settle(requestId: string, result: RunJsResult): boolean {
    const p = this.pending.get(requestId);
    if (!p) return false;
    this.pending.delete(requestId);
    clearTimeout(p.timer);
    p.resolve(result);
    return true;
  }
}
