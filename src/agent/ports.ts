/**
 * Agent Layer: Ports — the ONLY surface sdk-runner depends on.
 *
 * The runner never imports the Engine (no circular dependency): it is
 * constructed with these three ports and the permission store/broker.
 * The Engine implements all three, so the runner's call graph keeps
 * working exactly as it did under the retired adapter:
 *
 *   SdkEventPort     — activity.append / session.status / box bind+end
 *   CanvasToolPort   — the live canvas tool (run_js)
 *   SessionConfigPort — workspace path + model + started for `cwd`/`sessionId`/`resume`
 */

import type { ActivityPayload, NativeSessionStatus } from "@/protocol";
import type { EffortLevel } from "./claude-settings";
import type { SessionThemeSnapshot } from "./themes";
import type { CanvasTurnState } from "./canvas-turn-tracker";

/** SSE emissions the SDK runner triggers while streaming a turn. */
export interface SdkEventPort {
  /** Broadcasts an activity payload (activity.append) to the session stream. */
  emitActivity(sessionId: string, payload: ActivityPayload): void;
  /**
   * Requests a MAIN-agent status transition — the engine's single
   * validated writer (duplicates dropped, illegal transitions refused).
   */
  setStatus(
    sessionId: string,
    nativeStatus: NativeSessionStatus,
    message?: string,
    model?: string
  ): void;
  /**
   * Portal boxes: the SDK stream showed a canvas-box agent
   * bound to `box` (spawn prompt `BOX: <name>`, or its tool calls).
   */
  bindBox?(sessionId: string, box: string): void;
  /** A bound box agent's task settled (task_notification) → fallback + ✖. */
  endBox?(sessionId: string, box: string, status: "completed" | "failed" | "stopped"): void;
}

/** The in-process canvas MCP tool the runner dispatches (run_js). */
export interface CanvasToolPort {
  /** `caller` = the calling agent's dir ("main" or its box name). */
  execute(sessionId: string, toolName: string, args: Record<string, unknown>, caller?: string): Promise<string>;
  /**
   * Canvas-only channel: new user input reached the agent of `agentDir`
   * ("main" or a box name) — its canvas must be re-rendered this turn.
   */
  markCanvasInput?(sessionId: string, agentDir: string): void;
  /**
   * Valid save since the last input? Latest save rejected? (Stop hook).
   * Saves still in the watcher's debounce are processed first, so a save
   * made right before the turn ends counts.
   */
  canvasTurnState?(sessionId: string, agentDir: string): CanvasTurnState | Promise<CanvasTurnState>;
}

/** Runtime session config for the SDK query options (cwd, model, effort, start vs resume). */
export interface SessionConfigPort {
  getSession(
    sessionId: string
  ):
    | { workspacePath: string; model?: string; effort?: EffortLevel; started?: boolean; theme?: SessionThemeSnapshot }
    | undefined;
  /** The SDK confirmed the session's transcript exists (system/init) → later turns resume. */
  markStarted?(sessionId: string): void;
  /** Last measured box size — carried in a box agent's completion wakeup. */
  getBoxViewport?(sessionId: string, box: string): { width: number; height: number; hidden?: boolean } | undefined;
}