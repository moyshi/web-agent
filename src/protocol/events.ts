/**
 * Protocol: event payloads + ServerEvent union.
 *
 * The 8 live wire events (canvas.patch died with the 6 render tools —
 * the live canvas renders from tree.snapshot only; every new revision
 * fully reloads the iframe):
 * session.bootstrap · tree.snapshot · activity.append · session.status ·
 * permission.request · permission.resolved · box.state · canvas.run_js
 * (transient — not replayed) · canvas.host_state (host state.json writes:
 * the agent's task list) · session.background_tasks (the main query's
 * running background tasks, replace semantics) · page.elsewhere / page.taken_over (one live
 * page per session; sent to one stream only).
 * Legacy permission.present / question.present / transport.heartbeat are
 * dead, and so is session.id: session ids are stable UUIDs handed to the
 * SDK, so there is nothing to adopt and no URL to rewrite.
 */
import type { Envelope } from "./envelope";
import type { ComponentTree } from "./tree";
import type { NativeSessionStatus } from "./session-status";

export interface ActivityPayload {
  activityId: string;
  timestamp: string;
  kind: "tool" | "event" | "error" | "warning" | "session" | "decision";
  title: string;
  description?: string;
  status?: "pending" | "running" | "completed" | "failed" | "cancelled";
  rawEvent?: unknown;
  omittedFromCanvas?: boolean;
  /** Set when a box agent produced it; absent = the main agent. */
  box?: string;
  /**
   * A user message the agent has not received yet: Claude Code holds a
   * message sent while a tool runs until that tool ends. The page shows a
   * muted "waiting" label under it; the same card is re-sent without the
   * mark once it is delivered.
   */
  waiting?: boolean;
}

/**
 * One running background task of the main agent's query (a sub-agent, a
 * shell started with run_in_background, a monitor, a workflow …).
 */
export interface BackgroundTaskPayload {
  taskId: string;
  /** SDK task_type: "local_agent", "local_bash", "monitor", "local_workflow", "mcp_task", … */
  taskType: string;
  description: string;
  /** ISO time the server saw it start (elapsed counter). */
  startedAt: string;
}

/** The main agent's running background tasks (REPLACE semantics). */
export interface BackgroundTasksPayload {
  tasks: BackgroundTaskPayload[];
}

export interface SessionStatusPayload {
  nativeStatus: NativeSessionStatus;
  message?: string;
  model?: string;
  permissionMode?: string;
  /**
   * ISO start of the MAIN agent's current working period (server clock).
   * Present only while working; kept across a steered turn held open
   * across its first result. Absent = not working (or an older server).
   */
  startedAt?: string;
}

export interface SessionBootstrapPayload {
  nativeSessionId: string;
  workspacePath: string;
  model?: string;
  /** SDK effort level ("low" … "max"); absent = the model's default. */
  effort?: string;
  permissionMode?: string;
  tree: ComponentTree;
  recentActivity: ActivityPayload[];
  status: SessionStatusPayload;
  /** Sub-agent boxes known to this session (refresh mid-run restores them). */
  boxes?: BoxStatePayload[];
  /**
   * Approval cards still open for this session (main + boxes), with their
   * real input. The client REPLACES its cards with this list, so a reload
   * or a replay-gap resync shows exactly what the broker is waiting on.
   */
  approvals: PermissionRequestPayload[];
  /**
   * A main-canvas submit still waiting for the agent (its pending text): a
   * page that opens mid-turn (move, reload) locks the canvas with it.
   */
  pendingSubmit?: string;
  /** The main agent's running background tasks (absent = none / older server). */
  backgroundTasks?: BackgroundTaskPayload[];
}

export interface TreeSnapshotPayload {
  tree: ComponentTree;
  reason: "bootstrap" | "resync" | "save";
  /** Present when a save failed validation: tree holds the LAST GOOD state. */
  invalidSave?: string;
}

/** Inline approval card data from the PermissionBroker. */
export interface PermissionRequestPayload {
  requestId: string;
  sessionId: string;
  toolName: string;
  input: Record<string, unknown>;
  suggestions?: unknown[];
  /** Portal boxes: set when a box agent asks (the card shows which box). */
  box?: string;
}

/** An approval card was answered (or ended by an interrupt): the page drops it. */
export interface PermissionResolvedPayload {
  requestId: string;
  decision: "allow_once" | "allow_always" | "deny";
  reason?: string;
}

/**
 * Portal boxes: one sub-agent box changed. `revision` bumps
 * on every valid save of canvas/<box>/ — the client reloads the box iframe
 * from GET /api/canvas/frame/<sid>/<box>. `ended` = the box agent is gone
 * (client restores the main agent's fallback content + ✖ badge).
 */
export interface BoxStatePayload {
  box: string;
  revision: number;
  ended?: "completed" | "failed" | "stopped";
  /** Present when a box save failed validation (last good stays shown). */
  invalidSave?: string;
  /**
   * Bootstrap only: a submit in this box is still waiting for its agent
   * (its pending text). A page that opens mid-turn locks the box with it.
   */
  pending?: string;
}

/**
 * run_js (canvas tool): run `code` (an async function body) in the live
 * canvas of `box` (absent = main) in the session's page. It waits until
 * its page renders revision ≥ `revision` and is ready, runs the code and
 * POSTs /api/canvas/run-js. TRANSIENT: never stored in the replay buffer,
 * so a reconnect never re-runs it (run_js changes are temporary by design).
 */
export interface RunJsRequestPayload {
  requestId: string;
  box?: string;
  code: string;
  /** Newest saved revision of the target (main tree / box) to wait for. */
  revision: number;
  /** Time left for this request, including the wait for the page (ms). */
  timeoutMs: number;
}

/** What the page reports back for a run_js request. */
export interface RunJsResult {
  ok: boolean;
  /** Awaited return value as JSON (DOM nodes → outerHTML; ~10 KB cap). */
  result?: unknown;
  /** console output captured during the run. */
  logs: string[];
  /** Error message + stack (or "timed out"). */
  error?: string;
}

/**
 * A host write into a canvas's state.json (the agent's task list → "tasks",
 * pruned "taskNotes"). The page applies `patch` like canvas.setState (no
 * reload, nothing posted back); `state` is the full saved state (a later
 * remount starts from it). Replayable: applying it twice is harmless.
 */
export interface CanvasHostStatePayload {
  /** Absent = the main canvas. */
  box?: string;
  patch: Record<string, unknown>;
  state: Record<string, unknown>;
}

/**
 * One live page per session (agent/live-page.ts). Both are sent straight
 * to one stream (never replayed), which the server then closes:
 *  - page.elsewhere: this page asked to connect while another page is live.
 *    It does not connect; it shows `tree` (the last canvas) dimmed, with
 *    "Move it here?".
 *  - page.taken_over: another page took the session (Move here). This page
 *    disconnects and offers to move it back.
 */
export interface PageElsewherePayload {
  tree: ComponentTree;
}
export type PageTakenOverPayload = Record<string, never>;

export type ServerEvent =
  | Envelope<"session.bootstrap", SessionBootstrapPayload>
  | Envelope<"tree.snapshot", TreeSnapshotPayload>
  | Envelope<"activity.append", ActivityPayload>
  | Envelope<"session.status", SessionStatusPayload>
  | Envelope<"permission.request", PermissionRequestPayload>
  | Envelope<"permission.resolved", PermissionResolvedPayload>
  | Envelope<"box.state", BoxStatePayload>
  | Envelope<"canvas.run_js", RunJsRequestPayload>
  | Envelope<"canvas.host_state", CanvasHostStatePayload>
  | Envelope<"session.background_tasks", BackgroundTasksPayload>
  | Envelope<"page.elsewhere", PageElsewherePayload>
  | Envelope<"page.taken_over", PageTakenOverPayload>;