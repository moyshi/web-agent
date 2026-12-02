/**
 * Agent Layer: Permission Broker
 *
 * Implements the SDK `canUseTool` hook:
 *  - allow  → {behavior:"allow"}
 *  - deny   → {behavior:"deny", message}
 *  - ask    → SSE permission.request → inline overlay approval card →
 *             waits forever (until decision or Interrupt).
 *
 * "Allow always" writes the rule into the GLOBAL permission file (decision C3).
 */

import type { PermissionStore, EffectivePermissions } from "./permission-store";
import { isCanvasTool } from "./permission-store";
import { isOwnCanvasWrite, type CanvasWriteScope } from "./canvas-write-guard";

export interface PermissionRequestPayload {
  requestId: string;
  sessionId: string;
  toolName: string;
  input: Record<string, unknown>;
  suggestions?: unknown[];
  /** Portal boxes: set when a box agent (its own query) asks. */
  box?: string;
}

export interface PermissionResolvedPayload {
  requestId: string;
  decision: "allow_once" | "allow_always" | "deny";
  reason?: string;
}

export interface PermissionDecisionInput {
  requestId: string;
  decision: "allow_once" | "allow_always" | "deny";
  reason?: string;
}

interface PendingApproval {
  /** Exactly what the card was sent (listPending / bootstrap re-send it). */
  request: PermissionRequestPayload;
  resolve: (result: PermissionResult) => void;
  onAbort: () => void;
  signal: AbortSignal | undefined;
}

/** How one pending approval ends — the single input of settle(). */
type SettleOutcome = {
  /** Broadcast as permission.resolved. */
  resolved: Omit<PermissionResolvedPayload, "requestId">;
  /** Returned to the SDK's canUseTool. */
  result: PermissionResult;
};

const INTERRUPTED_RESULT: PermissionResult = {
  behavior: "deny",
  message: "Interrupted by user",
  interrupt: true,
};

/** Discriminated union compatible with the SDK's PermissionResult. */
export type PermissionResult =
  | { behavior: "allow" }
  | { behavior: "deny"; message: string; interrupt?: boolean };

export interface PermissionBrokerDeps {
  store: PermissionStore;
  emitRequest: (sessionId: string, payload: PermissionRequestPayload) => void;
  emitResolved: (sessionId: string, payload: PermissionResolvedPayload) => void;
}

export class PermissionBroker {
  private pending = new Map<string, PendingApproval>();

  constructor(private readonly deps: PermissionBrokerDeps) {}

  /** Approval cards still open for a session (main or box) — the sidebar's "waiting for you". */
  public pendingCount(sessionId: string): number {
    let n = 0;
    for (const p of this.pending.values()) if (p.request.sessionId === sessionId) n++;
    return n;
  }

  /**
   * Creates the `canUseTool` callback for one session turn.
   * effectiveSnapshot is captured once per turn for stable mode handling.
   */
  createCanUseTool(
    sessionId: string,
    effective: EffectivePermissions,
    box?: string,
    canvasScope?: CanvasWriteScope
  ) {
    return async (
      toolName: string,
      input: Record<string, unknown>,
      options: { signal?: AbortSignal; suggestions?: unknown[] } = {}
    ): Promise<PermissionResult> => {
      // Canvas tools are always allowed.
      if (isCanvasTool(toolName)) {
        return { behavior: "allow" };
      }

      // The agent's own canvas dir is always writable — every mode, plan
      // included (plan mode asks canUseTool even after a hook allow), and
      // over a deny rule. Live-tested on SDK 0.3.317.
      if (isOwnCanvasWrite(toolName, input, canvasScope)) {
        return { behavior: "allow" };
      }

      const rule = effective.rules[toolName] ?? "ask";

      // bypassPermissions ignores rules except deny.
      if (effective.mode === "bypassPermissions") {
        if (rule === "deny") {
          return { behavior: "deny", message: `Tool ${toolName} is denied by permission settings.` };
        }
        return { behavior: "allow" };
      }

      // auto mode takes the same path as default. Allow rules go to the SDK
      // as allowedTools and deny rules as disallowedTools, so the CLI applies
      // them before the classifier runs (live-tested on SDK 0.3.317: an
      // allowed PowerShell call ran with no classifier involved). A call
      // reaches canUseTool here only when the classifier cannot decide, and
      // then an "ask" (or unlisted) tool gets the normal approval card.
      if (rule === "allow") return { behavior: "allow" };
      if (rule === "deny") {
        return { behavior: "deny", message: `Tool ${toolName} is denied by permission settings.` };
      }

      // "ask" → inline approval card; waits forever until decision or abort.
      return await this.requestApproval(sessionId, toolName, input, options, box);
    };
  }

  private requestApproval(
    sessionId: string,
    toolName: string,
    input: Record<string, unknown>,
    options: { signal?: AbortSignal; suggestions?: unknown[] },
    box?: string
  ): Promise<PermissionResult> {
    // Already aborted → no card is ever shown for it.
    if (options.signal?.aborted) return Promise.resolve(INTERRUPTED_RESULT);

    const requestId = `perm_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const request: PermissionRequestPayload = {
      requestId,
      sessionId,
      toolName,
      input,
      suggestions: options.suggestions,
      ...(box ? { box } : {}),
    };

    const promise = new Promise<PermissionResult>((resolve) => {
      const onAbort = () =>
        this.settle(requestId, {
          resolved: { decision: "deny", reason: "interrupted" },
          result: INTERRUPTED_RESULT,
        });
      this.pending.set(requestId, { request, resolve, onAbort, signal: options.signal });
      options.signal?.addEventListener("abort", onAbort, { once: true });
    });

    this.deps.emitRequest(sessionId, request);
    return promise;
  }

  /**
   * The ONE way a pending approval ends (decision, abort signal, interrupt):
   * detach the abort listener, forget it, broadcast permission.resolved,
   * answer the SDK. False when it was already settled (stale).
   */
  private settle(requestId: string, outcome: SettleOutcome): boolean {
    const pending = this.pending.get(requestId);
    if (!pending) return false;
    pending.signal?.removeEventListener("abort", pending.onAbort);
    this.pending.delete(requestId);
    this.deps.emitResolved(pending.request.sessionId, { requestId, ...outcome.resolved });
    pending.resolve(outcome.result);
    return true;
  }

  /** Resolves a pending approval from the overlay card. Returns false if unknown/stale. */
  resolveDecision(decision: PermissionDecisionInput): boolean {
    const pending = this.pending.get(decision.requestId);
    if (!pending) return false;

    if (decision.decision === "deny") {
      return this.settle(decision.requestId, {
        resolved: { decision: "deny", reason: decision.reason },
        result: { behavior: "deny", message: decision.reason || "User denied this tool call." },
      });
    }

    if (decision.decision === "allow_always") {
      // "Always allow" persists to the GLOBAL file.
      try {
        this.deps.store.setGlobalRule(pending.request.toolName, "allow");
      } catch (err) {
        console.warn("[permission-broker] failed to persist always-allow rule", err);
      }
    }

    return this.settle(decision.requestId, {
      resolved: { decision: decision.decision },
      result: { behavior: "allow" },
    });
  }

  /**
   * Denies pending approvals for a session. scope "main" = only the main
   * agent's (⏸ Interrupt — box agents keep their approval cards);
   * "all" (default) = main + every box agent (⛔ Interrupt All);
   * { box } = that one box agent's only (■ Stop on a box tab).
   */
  rejectAllForSession(
    sessionId: string,
    reason = "interrupted",
    scope: "main" | "all" | { box: string } = "all"
  ): number {
    const inScope = (box: string | undefined): boolean => {
      if (scope === "main") return !box;
      if (typeof scope === "object") return box === scope.box;
      return true;
    };
    const targets = [...this.pending]
      .filter(([, p]) => p.request.sessionId === sessionId && inScope(p.request.box))
      .map(([requestId]) => requestId);
    let count = 0;
    for (const requestId of targets) {
      if (this.settle(requestId, { resolved: { decision: "deny", reason }, result: INTERRUPTED_RESULT })) count++;
    }
    return count;
  }

  hasPending(sessionId?: string): boolean {
    if (sessionId === undefined) return this.pending.size > 0;
    return this.pendingCount(sessionId) > 0;
  }

  /** Open approval cards (with their real input), oldest first. */
  listPending(sessionId?: string): PermissionRequestPayload[] {
    const out: PermissionRequestPayload[] = [];
    for (const pending of this.pending.values()) {
      if (sessionId && pending.request.sessionId !== sessionId) continue;
      out.push(pending.request);
    }
    return out;
  }
}
