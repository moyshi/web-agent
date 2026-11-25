/**
 * Agent Layer: Canvas Tool Dispatcher (live canvas, part ④)
 *
 * Executes the one canvas tool — rendering is the file+watcher pipeline
 * (canvas-watcher → tree.snapshot):
 *
 *   run_js() — runs code in the session's live canvas page (10s budget).
 *              Changes are temporary: lost on reload/refresh/a move to
 *              another page.
 *
 * Progress narration needs no tool: the SDK's own thinking, text and
 * tool-call events already stream into the activity feed
 * (sdk-event-map), and the canvas file itself is the agent's output.
 * There is no blocking tool either: the user's reply is the agent's next
 * user message (a new turn, or a steer into the running one).
 */

import type { CanvasStateStore } from "./canvas-state";
import type { SdkEventPort } from "./ports";
import { MAIN_BOX, normalizeBox } from "./box-names";
import type { CanvasTurnTracker } from "./canvas-turn-tracker";
import type { RunJsResult } from "@/protocol";
import { RUN_JS_MAX_CODE_CHARS } from "./run-js";

export const RUN_JS_TOOL = "run_js";

export type CanvasToolName = typeof RUN_JS_TOOL;

export interface CanvasToolDispatcherDeps {
  state: CanvasStateStore;
  events: SdkEventPort;
  /** Canvas-only channel: valid-save / rejected-save state per agent dir. */
  turns?: CanvasTurnTracker;
  /**
   * run_js transport: sends the code to the session's page and resolves
   * with its reply ({ok:false} when no page is open).
   */
  runJs?: (sessionId: string, box: string, code: string) => Promise<RunJsResult>;
}

export class CanvasToolDispatcher {
  constructor(private readonly deps: CanvasToolDispatcherDeps) {}

  /**
   * `caller` = the agent dir of the agent calling the tool: "main" for the
   * main agent's query, the box name for a box agent's own query.
   */
  public async execute(
    sessionId: string,
    toolName: string,
    args: Record<string, unknown>,
    caller: string = MAIN_BOX
  ): Promise<string> {
    try {
      if (toolName === RUN_JS_TOOL) {
        return await this.executeRunJs(sessionId, args, caller);
      }
      return `Error: unknown canvas tool '${toolName}'`;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return JSON.stringify({ error: message });
    }
  }

  /**
   * run_js({code, box?}): runs `code` (async function body) in the live
   * canvas page of `box` (omitted = main) in the session's page; returns
   * its { ok, result, logs, error }. Errors (as {ok:false}) come back
   * right away for: empty code, a box agent targeting another box, an
   * unknown/ended box, a rejected latest save, no open page.
   */
  private async executeRunJs(
    sessionId: string,
    args: Record<string, unknown>,
    caller: string
  ): Promise<string> {
    const fail = (error: string) => JSON.stringify({ ok: false, result: null, logs: [], error });
    const code = typeof args?.code === "string" ? args.code : "";
    if (!code.trim()) return fail("run_js needs non-empty `code` (an async function body).");
    if (code.length > RUN_JS_MAX_CODE_CHARS) {
      return fail(`code is too long (${code.length} chars, max ${RUN_JS_MAX_CODE_CHARS}).`);
    }

    let box: string;
    try {
      box = normalizeBox(args?.box);
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err));
    }

    // A box agent may only reach its own box (decision #7).
    if (caller !== MAIN_BOX && box !== caller) {
      const target = box === MAIN_BOX ? "the main canvas" : `box "${box}"`;
      return fail(`A box agent can only run code in its own box: pass box: "${caller}" (not ${target}).`);
    }

    if (box !== MAIN_BOX) {
      const rec = this.deps.state.getBox(sessionId, box);
      if (!rec) return fail(`No box "${box}" in this session.`);
      if (rec.kind === "ended") return fail(`Box "${box}" has ended (${rec.status}); its page is gone.`);
      if (!rec.revision) return fail(`Box "${box}" has no saved page yet: save its main.tsx or main.html first.`);
    }

    // Latest save rejected → the page is stale.
    const rejected = this.deps.turns?.state(sessionId, box).rejected;
    if (rejected) {
      return fail(`${rejected}. The page still shows the previous save: fix the file first, save, then call run_js again.`);
    }

    if (!this.deps.runJs) return fail("run_js is not available on this server.");
    const result = await this.deps.runJs(sessionId, box, code);
    return JSON.stringify({
      ok: result.ok,
      result: result.ok ? (result.result ?? null) : null,
      logs: result.logs,
      ...(result.ok ? {} : { error: result.error ?? "unknown error" }),
    });
  }
}
