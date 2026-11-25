/**
 * Agent Layer: SDK Runner (+ portal box agents)
 *
 * Owns one Claude Agent SDK `query()` CHANNEL per session:
 *  - streaming-input mode: the query is fed by an async user-message queue,
 *    so background box agents outlive a main turn and their
 *    task_notification wakes the main agent with their report
 *  - a channel stays open after a turn's `result` ONLY while background
 *    agent tasks are running; otherwise its input ends and the query
 *    finishes exactly like the old one-query-per-turn model
 *  - per-session serialised turn queue (existing sessionQueues semantics)
 *  - box agents: a `canvas-box` Agent spawn is intercepted by a
 *    PreToolUse hook and run as its OWN streaming query; each box turn's
 *    report wakes the main agent as a queued user message, and the
 *    query stays open: input inside the box is its next user message
 *    (sendToBox — steer while running, else a new turn) until stopped
 *  - ⏸ interrupt: aborts the main query only — box queries keep running ·
 *    ⛔ close: aborts the main query and every box query (Interrupt All)
 *  - stable session id: the session's own UUID is the SDK session id —
 *    first turn `options.sessionId`, later turns `options.resume`; the id
 *    never changes (no adoption, no aliases, no URL rewrite) and there is
 *    no retry: SDK errors surface like in regular Claude Code
 *  - SDK messages → sdk-event-map → events port; BackgroundTasks keeps a
 *    query alive while its background agents run
 *  - in-process canvas MCP server (run_js) + the
 *    `canvas-box` agent definition
 *  - canUseTool via PermissionBroker (Allow / Ask / Deny)
 *
 * Depends ONLY on the three ports (ports.ts) + the permission store/broker —
 * it never imports the Engine; the Engine is constructed around it. Nothing
 * is persisted here — the SDK transcript is the single source of truth.
 */

import {
  query as sdkQuery,
  listSessions as sdkListSessions,
  getSessionMessages as sdkGetSessionMessages,
  getSessionInfo as sdkGetSessionInfo,
  forkSession as sdkForkSession,
  deleteSession as sdkDeleteSession,
  renameSession as sdkRenameSession,
  type Options,
  type SDKUserMessage,
  type SDKControlGetContextUsageResponse,
  type ModelInfo,
  type AccountInfo,
} from "@anthropic-ai/claude-agent-sdk";
import { DEFAULT_MODEL_VALUE, type EffortLevel } from "./claude-settings";

import type { PermissionStore, EffectivePermissions } from "./permission-store";
import {
  CANVAS_WRITE_TOOL_MATCHER,
  agentCanvasDir,
  isCanvasWriteTool,
  isOwnCanvasWrite,
  type CanvasWriteScope,
} from "./canvas-write-guard";
import type { PermissionBroker } from "./permission-broker";
import type { SdkEventPort, CanvasToolPort, SessionConfigPort } from "./ports";
import { CANVAS_MCP_TOOL_NAMES, createCanvasMcpServer } from "./canvas-mcp";
import {
  isErrorResult,
  mapSdkMessage,
  type SdkEmission,
  type SdkMapperContext,
  type SdkMessageLike,
} from "./sdk-event-map";
import { buildCanvasSystemPrompt, CANVAS_BOX_AGENT_DEFINITION, buildBoxAgentPrompt } from "./system-prompt";
import { sessionThemeOrClassic } from "./themes";
import { agentCanvasRelPath } from "./canvas-files";
import { BackgroundTasks, CANVAS_BOX_AGENT } from "./background-tasks";
import { MAIN_BOX, boxFromSpawnPrompt } from "./box-names";
import { STOP_REASON_NOT_RENDERED, stopReasonRejected } from "./canvas-turn-tracker";
import { readTranscriptTimestamps, withTranscriptTimestamps } from "./transcript-timestamps";
import { randomUUID } from "node:crypto";
import { AuthRefusedError, authVerdict, buildAgentEnv, describeAuthFailure, type AuthVerdict } from "./auth";
import { launchDir } from "./app-paths";
import {
  acceptsTurn,
  isClosed,
  isTurnActive,
  openChannel as openChannelState,
  transition,
  INTERRUPTED,
  type ChannelEffect,
  type ChannelEvent,
  type ChannelState,
} from "./query-channel";

export { STEER_ACK_GRACE_MS } from "./query-channel";

/** The model label for status events: the session's pick, or the SDK's "default" row. */
function modelLabel(model: string | undefined): string {
  return model ?? DEFAULT_MODEL_VALUE;
}

/**
 * SDK query options for a session's model + effort, exactly as picked from
 * `supportedModels()`. The "default" row (or no pick) omits `model`, so
 * Claude Code runs its own default; no effort omits `effort` (the model's
 * default effort).
 */
export function modelOptions(session: { model?: string; effort?: EffortLevel } | undefined): Pick<Options, "model" | "effort"> {
  return {
    ...(session?.model && session.model !== DEFAULT_MODEL_VALUE ? { model: session.model } : {}),
    ...(session?.effort ? { effort: session.effort } : {}),
  };
}

/**
 * 'summary' (default): last response's usage + local estimates — ~0.6s.
 * 'full': one token-count API call per category — exact, but ~1 min on a
 * long session (live-measured 2026-11-09).
 */
export type ContextUsageDetail = "summary" | "full";

/**
 * Loose query signature so tests can inject async generators.
 * The real `query` remains assignable to this shape. The prompt is the
 * channel's streaming input; `interrupt` / `close` are optional so plain
 * generator mocks still work (the runner falls back to abort).
 */
export type SdkQueryFn = (
  params: { prompt: string | AsyncIterable<SDKUserMessage>; options?: Options }
) => AsyncIterable<unknown> & {
  interrupt?: () => Promise<void>;
  close?: () => void;
  getContextUsage?: (opts?: { detail?: ContextUsageDetail }) => Promise<SDKControlGetContextUsageResponse>;
  supportedModels?: () => Promise<ModelInfo[]>;
  accountInfo?: () => Promise<AccountInfo>;
  setModel?: (model?: string) => Promise<void>;
  applyFlagSettings?: (settings: { effortLevel?: EffortLevel | null }) => Promise<void>;
};

export interface SdkRunnerDeps {
  events: SdkEventPort;
  canvasTools: CanvasToolPort;
  sessions: SessionConfigPort;
  store: PermissionStore;
  broker: PermissionBroker;
  /** Query override for unit tests. */
  queryFn?: SdkQueryFn;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isSdkSessionUuid(id: string): boolean {
  return UUID_RE.test(id);
}


/** A steer (D5) could not be delivered: the running turn's input had ended. */
export class SteerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SteerError";
  }
}

/**
 * A submitted turn that never started: ⏸ / ⛔ cancelled the session's queue
 * while it was still waiting behind the running turn.
 */
export class TurnCancelledError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TurnCancelledError";
  }
}

/** Async user-message queue = a channel's streaming input. */
class InputQueue implements AsyncIterable<SDKUserMessage> {
  private items: SDKUserMessage[] = [];
  private waiters: Array<(r: IteratorResult<SDKUserMessage>) => void> = [];
  private ended = false;

  /**
   * Returns false when the queue has ended (nothing was pushed).
   * `priority: "next"` = steer: the SDK delivers the message inside the
   * running turn at its next tool boundary (live-tested, SDK 0.3.317).
   */
  push(text: string, priority?: "next", uuid?: string): boolean {
    if (this.ended) return false;
    const msg: SDKUserMessage = {
      type: "user",
      message: { role: "user", content: text },
      parent_tool_use_id: null,
      ...(priority ? { priority } : {}),
      ...(uuid ? { uuid } : {}),
    } as SDKUserMessage;
    const waiter = this.waiters.shift();
    if (waiter) waiter({ value: msg, done: false });
    else this.items.push(msg);
    return true;
  }

  end(): void {
    this.ended = true;
    for (const w of this.waiters.splice(0)) w({ value: undefined as never, done: true });
  }

  get isEnded(): boolean {
    return this.ended;
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: () => {
        const item = this.items.shift();
        if (item) return Promise.resolve({ value: item, done: false });
        if (this.ended) return Promise.resolve({ value: undefined as never, done: true });
        return new Promise((resolve) => this.waiters.push(resolve));
      },
      return: () => {
        this.end();
        return Promise.resolve({ value: undefined as never, done: true });
      },
    };
  }
}

/**
 * One live SDK query for a session. Its lifecycle is `state` — the pure
 * machine in query-channel.ts; the runner only executes its effects.
 */
interface Channel {
  key: string;
  model: string;
  input: InputQueue;
  abort: AbortController;
  query?: ReturnType<SdkQueryFn>;
  background: BackgroundTasks;
  state: ChannelState;
  /** Resolvers of submit() promises waiting for their turn to settle. */
  turnWaiters: Array<() => void>;
  /** Fallback timer for steers the CLI never acknowledges (armGrace / clearGrace). */
  steerGrace?: ReturnType<typeof setTimeout>;
  /** Resolves when the pump loop ends. */
  done: Promise<void>;
}

/** The fields of a main-query SDK message the channel machine reads. */
interface RawChannelMessage {
  type?: string;
  subtype?: string;
  command_uuid?: string;
  state?: string;
  parent_tool_use_id?: string | null;
  is_error?: boolean;
}

/** The channel-machine event an SDK message stands for (command_lifecycle is handled apart). */
function channelEventOf(m: RawChannelMessage): ChannelEvent | undefined {
  if (m.type === "result") return { type: "result", isError: isErrorResult(m) };
  if (m.type === "system" && m.subtype === "init") return { type: "init" };
  if (m.type === "system" && m.subtype === "task_notification") return { type: "taskNotification" };
  if ((m.type === "assistant" || m.type === "stream_event") && !m.parent_tool_use_id) return { type: "agentOutput" };
  return undefined;
}

/**
 * One box agent running as its own SDK query, fed by its own
 * streaming input: it stays alive between turns, and input inside its box
 * is its next user message (steer while a turn runs, else a new turn).
 * Its phase:
 *   turn ⇄ idle            (a result ends a turn; box input / a CLI-run
 *                            steer starts the next one)
 *   turn · idle → stoppedByUser   (■ stopBox / ⛔ close / replaced by a
 *                                  re-spawn: aborted, no wakeup)
 * The phase, the input end and the abort move together in stopByUser(),
 * so "stopped by the user but still running" cannot be represented. The
 * run leaves the runner's map when its query finishes, and reports endBox
 * exactly then (unless a replacement run already owns the box).
 */
class BoxRun {
  private phase: "turn" | "idle" | "stoppedByUser" = "turn";
  readonly abort = new AbortController();
  readonly input = new InputQueue();
  done: Promise<void> = Promise.resolve();

  constructor(readonly box: string) {}

  /** A box turn is in flight (between a pushed message and its result). */
  get turnActive(): boolean {
    return this.phase === "turn";
  }

  get stoppedByUser(): boolean {
    return this.phase === "stoppedByUser";
  }

  /** idle → turn (a stopped run stays stopped). */
  beginTurn(): void {
    if (this.phase === "idle") this.phase = "turn";
  }

  /** turn → idle (a result, or the query's end). */
  endTurn(): void {
    if (this.phase === "turn") this.phase = "idle";
  }

  /** ■ / ⛔ / replacement: end the input and abort the query; its end sends no wakeup. */
  stopByUser(): void {
    if (this.phase === "stoppedByUser") return;
    this.phase = "stoppedByUser";
    this.input.end();
    this.abort.abort();
  }
}

export class AgentSdkRunner {
  private queues = new Map<string, Promise<void>>();
  /**
   * Per-session queue generation: ⏸ / ⛔ bump it, so a submit already
   * chained behind the cancelled turn rejects (TurnCancelledError) instead
   * of starting once that turn's waiters are released.
   */
  private queueGens = new Map<string, number>();
  private channels = new Map<string, Channel>();
  /** canonical session → box name → its own running box-agent query. */
  private boxRuns = new Map<string, Map<string, BoxRun>>();
  constructor(private readonly deps: SdkRunnerDeps) {}

  private agentEnv(): Record<string, string | undefined> {
    return buildAgentEnv(process.env);
  }

  private get queryFn(): SdkQueryFn {
    return this.deps.queryFn ?? (sdkQuery as unknown as SdkQueryFn);
  }

  // ------------------------------------------------------------------ queue

  /** Serialised per-session submission (message composer / canvas submits). */
  submit(sessionId: string, text: string): Promise<void> {
    const trimmed = String(text ?? "").trim();
    if (!trimmed) return Promise.resolve();

    const gen = this.queueGens.get(sessionId) ?? 0;
    const prev = this.queues.get(sessionId) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(() => {
      if ((this.queueGens.get(sessionId) ?? 0) !== gen) {
        throw new TurnCancelledError("The session was interrupted before this message's turn started.");
      }
      return this.runTurn(sessionId, trimmed);
    });
    this.queues.set(sessionId, next);
    next.finally(() => {
      if (this.queues.get(sessionId) === next) this.queues.delete(sessionId);
    }).catch(() => {});
    return next;
  }

  /**
   * The user's own input to the MAIN agent (composer / slide click, D5).
   * While a main turn is running it STEERS that turn: the text is pushed
   * into the live streaming input with priority 'next' — no interrupt, no
   * new turn, no queue-until-turn-end. Idle → a new serialised turn (same
   * as submit()).
   * The steer is stamped with a uuid and tracked until the CLI reports it
   * answered (`command_lifecycle` completed/cancelled). A steer that missed
   * the turn's last tool boundary is run by the CLI as a second turn after
   * the first `result` — the main turn stays active until then (issue 4).
   * The SDK does not echo a steered message, so it is emitted here as a
   * main-agent activity. Throws SteerError when the running turn's input
   * can no longer take it — never silently queued instead.
   */
  send(sessionId: string, text: string): { steered: true } | { steered: false; turn: Promise<void> } {
    const trimmed = String(text ?? "").trim();
    if (!trimmed) return { steered: false, turn: Promise.resolve() };
    const channel = this.channels.get(sessionId);
    if (!channel || !isTurnActive(channel.state)) return { steered: false, turn: this.submit(sessionId, trimmed) };

    const uuid = randomUUID();
    if (!channel.input.push(trimmed, "next", uuid)) {
      throw new SteerError("The running turn ended before the message could be delivered. Send it again.");
    }
    this.dispatch(channel, { type: "steer", uuid });
    // Canvas-only channel: a steer is new user input — the turn must end
    // with a re-rendered canvas, same as a fresh turn (runTurn).
    this.deps.canvasTools.markCanvasInput?.(sessionId, MAIN_BOX);
    this.deps.events.emitActivity(sessionId, {
      activityId: `steer_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      timestamp: new Date().toISOString(),
      kind: "event",
      title: `You (steered): ${trimmed.length > 80 ? `${trimmed.slice(0, 80)}…` : trimmed}`,
      description: trimmed,
      status: "completed",
      rawEvent: { type: "user_steer", text: trimmed },
    });
    return { steered: true };
  }

  /**
   * ⏸ Interrupt — the MAIN agent's current turn only (decision #14).
   * Box agents run in their OWN queries, so
   * aborting the main query never touches them. Live test (2026-11-08):
   * `query.interrupt()` KILLS in-query background tasks, so there is no
   * in-place interrupt path — the main query is simply aborted.
   */
  interrupt(sessionId: string): void {
    this.cancelQueued(sessionId);
    const channel = this.channels.get(sessionId);
    if (channel) this.dispatch(channel, { type: "abort", reason: "interrupted" });
    // Box agents' approval cards survive ⏸ (they belong to other queries).
    this.deps.broker.rejectAllForSession(sessionId, "interrupted", "main");
    // The engine's own `interrupted` is a duplicate of this — the status
    // machine (Engine.setStatus) drops it. The closed channel writes nothing.
    this.deps.events.setStatus(sessionId, "interrupted", INTERRUPTED);
  }

  /** Cancels every submit still waiting in the session's queue (they reject). */
  private cancelQueued(sessionId: string): void {
    this.queueGens.set(sessionId, (this.queueGens.get(sessionId) ?? 0) + 1);
    this.queues.delete(sessionId);
  }

  /**
   * ⛔ Close — Interrupt All: aborts the main query AND
   * every box-agent query of the session. No completion wakeups follow.
   * The next submit opens a fresh channel with `resume` (resumable session).
   */
  close(sessionId: string): void {
    this.cancelQueued(sessionId);
    const channel = this.channels.get(sessionId);
    if (channel) this.dispatch(channel, { type: "abort", reason: "closed" });
    for (const run of this.boxRuns.get(sessionId)?.values() ?? []) run.stopByUser();
    this.deps.broker.rejectAllForSession(sessionId, "interrupted");
  }

  /**
   * ■ Stop one box agent: aborts only that box's own query (box ended,
   * fallback + ✖) and denies its pending approvals. Main and other boxes
   * keep running. Stopped by the user → no completion wakeup (same as
   * close()). Also how a long-lived idle box agent is ended. Returns false
   * when the box has no live agent.
   */
  stopBox(sessionId: string, box: string): boolean {
    const run = this.boxRuns.get(sessionId)?.get(box);
    if (!run) return false;
    run.stopByUser();
    this.deps.broker.rejectAllForSession(sessionId, "interrupted", { box });
    return true;
  }

  /**
   * Input inside a box → that box agent's next user message (decision #7):
   * "steered" into its running turn (priority 'next'), else a new "turn"
   * of its live session; "ended" when the box has no live agent.
   */
  sendToBox(sessionId: string, box: string, text: string): "steered" | "turn" | "ended" {
    const run = this.boxRuns.get(sessionId)?.get(box);
    const trimmed = String(text ?? "").trim();
    if (!run || run.input.isEnded) return "ended";
    if (!trimmed) return run.turnActive ? "steered" : "turn";
    const steer = run.turnActive;
    if (!run.input.push(trimmed, steer ? "next" : undefined)) return "ended";
    run.beginTurn();
    // Canvas-only channel: new input → this box turn must re-render.
    this.deps.canvasTools.markCanvasInput?.(sessionId, box);
    this.deps.events.emitActivity(sessionId, {
      activityId: `box_in_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      timestamp: new Date().toISOString(),
      kind: "event",
      title: `You → ${box}: ${trimmed.length > 80 ? `${trimmed.slice(0, 80)}…` : trimmed}`,
      description: trimmed,
      status: "completed",
      rawEvent: { type: "box_input", box, text: trimmed, steered: steer },
      box,
    });
    return steer ? "steered" : "turn";
  }

  /** Box names with a live box-agent query in this session. */
  runningBoxes(sessionId: string): string[] {
    return [...(this.boxRuns.get(sessionId)?.keys() ?? [])];
  }

  /** Resolves when every running box agent of the session has finished (tests). */
  async settleBoxes(sessionId: string): Promise<void> {
    const runs = [...(this.boxRuns.get(sessionId)?.values() ?? [])];
    await Promise.all(runs.map((r) => r.done));
  }

  // ------------------------------------------------------- box agent queries

  /** Where `agentDir` may always write: its own canvas dir, paths resolved against the session cwd. */
  private canvasWriteScope(sessionId: string, agentDir: string): CanvasWriteScope {
    const cwd = this.deps.sessions.getSession(sessionId)?.workspacePath ?? launchDir();
    return { cwd, canvasDir: agentCanvasDir(cwd, sessionId, agentDir) };
  }

  /**
   * Canvas always writable: file tools are kept OUT of `disallowedTools`
   * (that would remove them entirely, canvas included). This PreToolUse
   * hook enforces a deny rule on them instead, for every path except the
   * agent's own canvas dir. A hook deny holds in every permission mode.
   */
  private canvasWriteDenyHook(effective: EffectivePermissions, scope: CanvasWriteScope) {
    return async (input: unknown) => {
      const { tool_name: toolName, tool_input: toolInput } = (input ?? {}) as {
        tool_name?: string;
        tool_input?: Record<string, unknown>;
      };
      if (!toolName || !effective.deny.includes(toolName)) return {};
      if (isOwnCanvasWrite(toolName, toolInput, scope)) return {};
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse" as const,
          permissionDecision: "deny" as const,
          permissionDecisionReason: `Tool ${toolName} is denied by permission settings (only your canvas dir is writable).`,
        },
      };
    };
  }

  /**
   * PreToolUse hook on the main query: a `canvas-box` Agent
   * spawn is NOT run inside the main query. The host starts it as its own
   * query and answers the Agent call with a deny whose reason tells the
   * model the box agent is running (live-tested: the model accepts it).
   * Every other Agent/Task call passes through untouched.
   */
  private boxSpawnHook(sessionId: string) {
    const deny = (reason: string) => ({
      hookSpecificOutput: {
        hookEventName: "PreToolUse" as const,
        permissionDecision: "deny" as const,
        permissionDecisionReason: reason,
      },
    });
    return async (input: unknown) => {
      const toolInput = ((input as { tool_input?: Record<string, unknown> })?.tool_input ?? {}) as Record<string, unknown>;
      if (toolInput.subagent_type !== CANVAS_BOX_AGENT) return {};
      const box = boxFromSpawnPrompt(toolInput.prompt);
      if (!box) {
        return deny(
          'canvas-box spawn rejected: the FIRST line of the prompt must be "BOX: <name>" (lowercase letters, digits, "-" or "_"; not "main").'
        );
      }
      const existing = this.boxRuns.get(sessionId)?.get(box);
      if (existing?.turnActive) {
        return deny(`Box "${box}" already has a running agent. Wait for its report, or use another box name.`);
      }
      // An idle box agent (alive between turns) is replaced by a fresh one.
      if (existing) {
        existing.stopByUser();
        this.boxRuns.get(sessionId)?.delete(box);
      }
      this.startBoxRun(sessionId, box, String(toolInput.prompt));
      const boxDir = agentCanvasRelPath(sessionId, box);
      return deny(
        `Not an error: box agent "${box}" was started by the host as its own session and is now running in its box (canvas dir ${boxDir}). Its final report will arrive later as a new user message. Continue; do not retry this call.`
      );
    };
  }

  /**
   * Canvas-only channel guard (SDK Stop hook): the user reads only the
   * canvas, so a turn may not end while `agentDir`'s canvas is stale (no
   * valid save since the last user input) or its latest save was rejected.
   * Blocks ONCE — `stop_hook_active` (the agent is already continuing
   * because of this hook) always lets it stop, so it can never loop.
   */
  private canvasStopHook(sessionId: string, agentDir: string) {
    return async (input: unknown) => {
      if ((input as { stop_hook_active?: boolean })?.stop_hook_active) return {};
      const state = await this.deps.canvasTools.canvasTurnState?.(sessionId, agentDir);
      if (!state) return {};
      if (state.rejected) return { decision: "block" as const, reason: stopReasonRejected(state.rejected) };
      if (!state.saved) return { decision: "block" as const, reason: STOP_REASON_NOT_RENDERED };
      return {};
    };
  }

  private buildBoxOptions(sessionId: string, box: string, abortController: AbortController): Options {
    const session = this.deps.sessions.getSession(sessionId);
    const effective = this.deps.store.resolveEffective(sessionId);
    const scope = this.canvasWriteScope(sessionId, box);
    return {
      cwd: session?.workspacePath ?? launchDir(),
      ...modelOptions(session),
      includePartialMessages: false,
      persistSession: false,
      permissionMode: effective.mode,
      allowedTools: [...effective.allow, ...CANVAS_MCP_TOOL_NAMES],
      disallowedTools: effective.deny.filter((t) => !isCanvasWriteTool(t)),
      canUseTool: this.deps.broker.createCanUseTool(sessionId, effective, box, scope),
      mcpServers: {
        // callerBox = this box: run_js keeps a box agent inside its own box.
        canvas: createCanvasMcpServer(
          sessionId,
          {
            execute: (sid, toolName, args, caller) => this.deps.canvasTools.execute(sid, toolName, args, caller),
          },
          box
        ),
      },
      systemPrompt: {
        type: "preset" as const,
        preset: "claude_code" as const,
        append: buildBoxAgentPrompt(box, sessionId, sessionThemeOrClassic(session?.theme)),
      },
      hooks: {
        PreToolUse: [{ matcher: CANVAS_WRITE_TOOL_MATCHER, hooks: [this.canvasWriteDenyHook(effective, scope)] }],
        Stop: [{ hooks: [this.canvasStopHook(sessionId, box)] }],
      },
      abortController,
      env: this.agentEnv(),
    };
  }

  /**
   * The box agent's report wakes the main agent as a user message,
   * queued behind any running main turn. Carries the box size.
   */
  private wakeMainWithBoxReport(sessionId: string, box: string, status: string, report: string): void {
    const vp = this.deps.sessions.getBoxViewport?.(sessionId, box);
    const size = vp ? ` (box ${vp.width}x${vp.height}${vp.hidden ? ", hidden" : ""})` : "";
    // SDK errors of that turn are reported by its channel; a wakeup
    // cancelled by ⏸ while queued is shown, never dropped silently.
    void this.submit(sessionId, `[Box agent "${box}" ${status}${size}]\n\n${report.trim() || "(no report)"}`).catch(
      (err) => {
        if (!(err instanceof TurnCancelledError)) return;
        this.deps.events.emitActivity(sessionId, {
          activityId: `box_wake_cancel_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
          timestamp: new Date().toISOString(),
          kind: "error",
          title: `Box agent "${box}" report not delivered`,
          description: "The main agent was interrupted before the report's turn started.",
          status: "failed",
          rawEvent: { type: "box_wakeup_cancelled", box },
        });
      }
    );
  }

  /**
   * Runs one box agent as its own query with a streaming input. Each box
   * turn's `result` wakes the main agent with its report; the query
   * stays open for input inside the box (sendToBox) until it is stopped
   * (stopBox / close) or fails — then the box ends (fallback + ✖).
   */
  private startBoxRun(sessionId: string, box: string, prompt: string): void {
    let runs = this.boxRuns.get(sessionId);
    if (!runs) {
      runs = new Map();
      this.boxRuns.set(sessionId, runs);
    }
    const run = new BoxRun(box);
    runs.set(box, run);
    this.deps.events.bindBox?.(sessionId, box);
    this.deps.canvasTools.markCanvasInput?.(sessionId, box);

    run.done = (async () => {
      let status: "completed" | "failed" | "stopped" = "completed";
      /** A result not yet reported to the main agent (a turn that ended with the query). */
      let unreported = false;
      let report = "";
      try {
        await this.assertAuthAllowed();
        run.input.push(prompt);
        const q = this.queryFn({ prompt: run.input, options: this.buildBoxOptions(sessionId, box, run.abort) });
        const ctx: SdkMapperContext = {
          nextActivityId: () => `box_act_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        };
        for await (const msg of q) {
          const m = msg as { type?: string; subtype?: string; result?: string; is_error?: boolean };
          if (m.type === "result") {
            // A box result never drives the main status pill.
            run.endTurn();
            report = m.result ?? "";
            const failed = isErrorResult(m);
            if (failed) status = "failed";
            if (!run.stoppedByUser) this.wakeMainWithBoxReport(sessionId, box, failed ? "failed" : "completed", report);
            unreported = false;
            continue;
          }
          if (m.type === "assistant" || (m.type === "system" && m.subtype === "init")) {
            // A turn is running (e.g. a steer that missed the last tool
            // boundary runs as a turn of its own after the result).
            run.beginTurn();
            unreported = true;
          }
          for (const emission of mapSdkMessage(msg as SdkMessageLike, ctx)) {
            if (emission.kind !== "activity") continue;
            // Tagged with its box: the activity panel shows it only in
            // the box's own tab and in All (never in Main).
            this.deps.events.emitActivity(sessionId, { ...emission.payload, box });
          }
        }
        if (run.abort.signal.aborted || run.stoppedByUser) status = "stopped";
      } catch (err) {
        status = run.abort.signal.aborted ? "stopped" : "failed";
        report = err instanceof Error ? err.message : String(err);
        unreported = true;
      } finally {
        run.endTurn();
        run.input.end();
        const map = this.boxRuns.get(sessionId);
        if (map?.get(box) === run) map.delete(box);
        // A replacement run already owns the box → leave it bound.
        if (!map?.has(box)) this.deps.events.endBox?.(sessionId, box, status);
        if (!run.stoppedByUser && unreported) this.wakeMainWithBoxReport(sessionId, box, status, report);
      }
    })();
  }

  /** True while a main turn is in flight for the session. */
  isRunning(sessionId: string): boolean {
    const channel = this.channels.get(sessionId);
    return !!channel && isTurnActive(channel.state);
  }

  /** True while background agents keep the session's query alive. */
  hasBackgroundWork(sessionId: string): boolean {
    return this.channels.get(sessionId)?.background.hasBackgroundWork() ?? false;
  }

  // ------------------------------------------------------ channel machine

  /** Feeds one event to the channel's machine and executes its effects. */
  private dispatch(channel: Channel, event: ChannelEvent): void {
    const { state, effects } = transition(channel.state, event, {
      now: Date.now(),
      backgroundWork: channel.background.hasBackgroundWork(),
    });
    channel.state = state;
    // A closed channel is no longer the session's: the next turn opens a
    // fresh one, and nothing of this one may reach it.
    if (isClosed(state) && this.channels.get(channel.key) === channel) this.channels.delete(channel.key);
    for (const effect of effects) this.runEffect(channel, effect);
  }

  private runEffect(channel: Channel, effect: ChannelEffect): void {
    switch (effect.type) {
      case "setStatus":
        this.deps.events.setStatus(channel.key, effect.status, effect.message, channel.model);
        return;
      case "releaseWaiters":
        for (const resolve of channel.turnWaiters.splice(0)) resolve();
        return;
      case "endInput":
        channel.input.end();
        return;
      case "armGrace":
        if (channel.steerGrace) clearTimeout(channel.steerGrace);
        channel.steerGrace = setTimeout(() => {
          channel.steerGrace = undefined;
          this.dispatch(channel, { type: "graceExpired" });
        }, effect.delayMs);
        return;
      case "clearGrace":
        if (channel.steerGrace) clearTimeout(channel.steerGrace);
        channel.steerGrace = undefined;
        return;
      case "abortQuery":
        try {
          channel.abort.abort();
        } catch {}
        try {
          channel.query?.close?.();
        } catch {}
        return;
      case "reportError": {
        const authFailure = describeAuthFailure(effect.message);
        this.deps.events.emitActivity(channel.key, {
          activityId: `err_${Date.now()}`,
          timestamp: new Date().toISOString(),
          kind: "error",
          title: authFailure?.title ?? "Agent turn failed",
          description: authFailure?.description ?? effect.message,
          status: "failed",
          rawEvent: { type: "turn_error", message: effect.message, ...(authFailure ? { notLoggedIn: true } : {}) },
        });
        return;
      }
    }
  }

  // --------------------------------------------------------------- turn core

  /**
   * `start` hands the SDK our own id (`options.sessionId`) so the transcript
   * is created under it; `resume` continues that transcript. Either way the
   * SDK session id is the session's fixed id — it never changes.
   */
  private buildOptions(
    sessionId: string,
    mode: "start" | "resume",
    abortController: AbortController
  ): Options {
    const session = this.deps.sessions.getSession(sessionId);
    const effective = this.deps.store.resolveEffective(sessionId);

    const allowedTools = [...effective.allow, ...CANVAS_MCP_TOOL_NAMES];
    const scope = this.canvasWriteScope(sessionId, MAIN_BOX);

    return {
      cwd: session?.workspacePath ?? launchDir(),
      ...modelOptions(session),
      ...(mode === "resume" ? { resume: sessionId } : { sessionId }),
      includePartialMessages: true,
      permissionMode: effective.mode,
      allowedTools,
      disallowedTools: effective.deny.filter((t) => !isCanvasWriteTool(t)),
      canUseTool: this.deps.broker.createCanUseTool(sessionId, effective, undefined, scope),
      mcpServers: {
        canvas: createCanvasMcpServer(
          sessionId,
          {
            execute: (sid, toolName, args, caller) => this.deps.canvasTools.execute(sid, toolName, args, caller),
          },
          MAIN_BOX
        ),
      },
      // Portal boxes: the box-agent tier is a registered agent
      // type, but its spawns are intercepted and run as their own
      // query so ⏸ Interrupt on the main query never kills them.
      agents: {
        [CANVAS_BOX_AGENT]: CANVAS_BOX_AGENT_DEFINITION,
      },
      hooks: {
        PreToolUse: [
          { matcher: "Agent|Task", hooks: [this.boxSpawnHook(sessionId)] },
          { matcher: CANVAS_WRITE_TOOL_MATCHER, hooks: [this.canvasWriteDenyHook(effective, scope)] },
        ],
        Stop: [{ hooks: [this.canvasStopHook(sessionId, MAIN_BOX)] }],
      },
      systemPrompt: {
        type: "preset" as const,
        preset: "claude_code" as const,
        append: buildCanvasSystemPrompt(sessionId, sessionThemeOrClassic(session?.theme)),
      },
      abortController,
      env: this.agentEnv(),
    };
  }

  /**
   * Activities + transcript start. The mapper's result status is NOT
   * written: the channel machine owns every main status of its query.
   */
  private applyEmissions(channelId: string, emissions: SdkEmission[]): void {
    for (const emission of emissions) {
      if (emission.kind === "session_id") {
        // system/init: the transcript now exists under our fixed id.
        if (emission.sessionId !== channelId) {
          console.warn(
            `[sdk-runner] SDK reported session ${emission.sessionId}, expected ${channelId}`
          );
        }
        this.deps.sessions.markStarted?.(channelId);
      } else if (emission.kind === "activity") {
        this.deps.events.emitActivity(channelId, emission.payload);
      }
    }
  }

  /**
   * Runs one user turn. Resolves when that turn settles: at its `result`
   * when the channel stays open for background agents, else when the
   * query finishes. An open idle channel receives the text directly.
   */
  async runTurn(sessionId: string, text: string): Promise<void> {
    // Canvas-only channel: this input must end with a re-rendered canvas.
    this.deps.canvasTools.markCanvasInput?.(sessionId, MAIN_BOX);
    const live = this.channels.get(sessionId);
    if (live && acceptsTurn(live.state) && !live.input.isEnded) {
      const settled = new Promise<void>((resolve) => live.turnWaiters.push(resolve));
      this.dispatch(live, { type: "userTurn" });
      live.input.push(text);
      return settled;
    }
    // A draining query (input ended, the CLI finishing an extra turn)
    // still writes this session's status: let it finish first, so two
    // queries never run for one session.
    if (live) await live.done;
    return this.openChannel(sessionId, text);
  }

  private openChannel(sessionId: string, text: string): Promise<void> {
    const { state, effects } = openChannelState();
    const channel: Channel = {
      key: sessionId,
      model: modelLabel(this.deps.sessions.getSession(sessionId)?.model),
      input: new InputQueue(),
      abort: new AbortController(),
      background: new BackgroundTasks(),
      state,
      turnWaiters: [],
      done: Promise.resolve(),
    };
    this.channels.set(sessionId, channel);
    for (const effect of effects) this.runEffect(channel, effect);

    const settled = new Promise<void>((resolve) => channel.turnWaiters.push(resolve));
    channel.done = this.pump(channel, sessionId, text);
    return settled;
  }

  private async pump(channel: Channel, sessionId: string, text: string): Promise<void> {
    // Sessions minted here (started === false) start under their own id;
    // everything else resumes it. ONE try, no fallbacks: a missing
    // transcript or an id already in use is an error, exactly as with
    // `claude --resume` / `claude --session-id` — it is never papered over
    // by silently starting a new conversation.
    const mode: "start" | "resume" =
      this.deps.sessions.getSession(sessionId)?.started === false ? "start" : "resume";

    try {
      await this.assertAuthAllowed();
      channel.input.push(text);
      const q = this.queryFn({
        prompt: channel.input,
        options: this.buildOptions(sessionId, mode, channel.abort),
      });
      channel.query = q;

      const ctx: SdkMapperContext = {
        nextActivityId: () => `sdk_act_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        model: channel.model,
      };

      for await (const msg of q) {
        // ⏸ / ⛔ closed this channel: nothing of the old query may reach the
        // session any more (the next turn may already run on a new channel).
        if (isClosed(channel.state)) break;
        const m = msg as RawChannelMessage;

        if (m.type === "command_lifecycle") {
          this.dispatch(channel, { type: "lifecycle", uuid: m.command_uuid, state: m.state });
          continue;
        }

        this.applyEmissions(channel.key, mapSdkMessage(msg as SdkMessageLike, ctx));
        // Background-work accounting only (box agents run as their own queries).
        channel.background.observe(msg);

        const event = channelEventOf(m);
        if (event) this.dispatch(channel, event);
      }
      this.dispatch(channel, { type: "streamEnd" });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.dispatch(channel, {
        type: "streamThrew",
        message,
        aborted: channel.abort.signal.aborted || /abort/i.test(message),
      });
    }
  }

  // ------------------------------------------------------- model + effort

  private modelsCache?: Promise<ModelInfo[]>;

  /**
   * The model list Claude Code's `/model` shows: `supportedModels()` of a
   * short-lived query with no input message (no tokens, nothing persisted),
   * closed right after. Cached per process; a failure is not cached.
   */
  supportedModels(): Promise<ModelInfo[]> {
    if (!this.modelsCache) {
      this.modelsCache = this.probeSupportedModels().catch((err) => {
        this.modelsCache = undefined;
        throw err;
      });
    }
    return this.modelsCache;
  }

  private probeSupportedModels(): Promise<ModelInfo[]> {
    return this.withProbeQuery("supportedModels", (q) => q.supportedModels?.());
  }

  /**
   * Whether web-agent may run with the machine's credentials (auth.ts):
   * `accountInfo()` of a short-lived probe query (~1s, no tokens). Not
   * cached, so a reload after setting a key sees the new state.
   */
  async authStatus(): Promise<AuthVerdict & { email?: string }> {
    const info = await this.withProbeQuery("accountInfo", (q) => q.accountInfo?.());
    const verdict = authVerdict(info, this.agentEnv());
    return { ...verdict, ...(info.email ? { email: info.email } : {}) };
  }

  private authStatusCache?: Promise<AuthVerdict & { email?: string }>;

  /**
   * `authStatus()` for the UI, cached for the whole server run: the probe
   * spawns Claude Code (~740 ms), too slow to pay on every page load.
   * Concurrent callers share one in-flight probe. A verdict (allowed or
   * refused) stays until `refresh` (the not-logged-in screen's Recheck); a
   * probe that throws is not cached, and its error reaches the caller.
   * The query gate (assertAuthAllowed) does not use this.
   */
  cachedAuthStatus(opts: { refresh?: boolean } = {}): Promise<AuthVerdict & { email?: string }> {
    if (!this.authStatusCache || opts.refresh) {
      const probe: Promise<AuthVerdict & { email?: string }> = this.authStatus().catch((err) => {
        if (this.authStatusCache === probe) this.authStatusCache = undefined;
        throw err;
      });
      this.authStatusCache = probe;
    }
    return this.authStatusCache;
  }

  /** When the auth gate last allowed a query (credentials rarely change mid-run). */
  private authAllowedAt = 0;
  private static readonly AUTH_ALLOWED_TTL_MS = 5 * 60_000;

  /**
   * Checked before every query starts (turns and box agents), so web-agent
   * never runs on a Claude subscription (or with no auth).
   */
  private async assertAuthAllowed(): Promise<void> {
    if (Date.now() - this.authAllowedAt < AgentSdkRunner.AUTH_ALLOWED_TTL_MS) return;
    const verdict = await this.authStatus();
    if (!verdict.allowed) throw new AuthRefusedError(verdict);
    this.authAllowedAt = Date.now();
  }

  /**
   * Runs one control request on a query with no input message (no tokens,
   * nothing persisted), closed right after. `use` returns undefined when
   * the query lacks the method → an error naming it.
   */
  private async withProbeQuery<T>(
    method: string,
    use: (q: ReturnType<SdkQueryFn>) => Promise<T> | undefined
  ): Promise<T> {
    const abort = new AbortController();
    const input = new InputQueue();
    const q = this.queryFn({
      prompt: input,
      options: {
        cwd: launchDir(),
        persistSession: false,
        settingSources: [],
        abortController: abort,
        env: this.agentEnv(),
      },
    });
    const pending = use(q);
    if (!pending) {
      input.end();
      q.close?.();
      throw new Error(`This SDK query does not support ${method}().`);
    }
    const drain = (async () => {
      try {
        for await (const _ of q) {
          // ignore
        }
      } catch {}
    })();
    try {
      return await pending;
    } finally {
      input.end();
      try {
        abort.abort();
      } catch {}
      try {
        q.close?.();
      } catch {}
      void drain;
    }
  }

  /**
   * Applies the session's (already stored) model + effort to its live
   * query, like `/model` + `/effort` mid-session. No live query → nothing
   * to do: the next turn's options carry them.
   */
  async applyModelChange(sessionId: string): Promise<void> {
    const live = this.channels.get(sessionId)?.query;
    if (!live) return;
    const session = this.deps.sessions.getSession(sessionId);
    const opts = modelOptions(session);
    await live.setModel?.(opts.model);
    await live.applyFlagSettings?.({ effortLevel: opts.effort ?? null });
  }

  // ---------------------------------------------------------- context usage

  /**
   * The /context breakdown for the session's MAIN agent.
   * A live channel answers from its own query. An idle session is answered
   * by a short-lived probe query: same options as a real turn, `resume` for
   * a started session, `persistSession: false` and no input message, so the
   * probe never writes to the transcript. It is closed right after.
   */
  async getContextUsage(
    sessionId: string,
    detail: ContextUsageDetail = "summary"
  ): Promise<SDKControlGetContextUsageResponse> {
    const live = this.channels.get(sessionId)?.query;
    if (live?.getContextUsage) return live.getContextUsage({ detail });

    await this.assertAuthAllowed();
    const started = this.deps.sessions.getSession(sessionId)?.started !== false;
    const abort = new AbortController();
    const input = new InputQueue();
    const options: Options = {
      ...this.buildOptions(sessionId, started ? "resume" : "start", abort),
      persistSession: false,
      includePartialMessages: false,
    };
    if (!started) delete options.sessionId;

    const q = this.queryFn({ prompt: input, options });
    if (!q.getContextUsage) {
      input.end();
      q.close?.();
      throw new Error("This SDK query does not support getContextUsage().");
    }
    // Drain the (empty) stream so the probe's messages never back up.
    const drain = (async () => {
      try {
        for await (const _ of q) {
          // ignore
        }
      } catch {}
    })();
    try {
      return await q.getContextUsage({ detail });
    } finally {
      input.end();
      try {
        abort.abort();
      } catch {}
      try {
        q.close?.();
      } catch {}
      void drain;
    }
  }

  // ------------------------------------------------- SDK session management

  /** Sessions list for the workspace (Back → sessions list). */
  async listWorkspaceSessions(dir: string) {
    return sdkListSessions({ dir });
  }

  /** Every session Claude Code knows about, across all project dirs (sidebar). */
  async listAllSessions() {
    return sdkListSessions();
  }

  /** Claude Code's own rename (appends a custom-title entry to the transcript, like /rename). */
  async renameSessionById(sessionId: string, title: string, dir?: string): Promise<void> {
    await sdkRenameSession(sessionId, title, dir ? { dir } : undefined);
  }

  /** SDK metadata for one session (searches every project dir); undefined = no transcript. */
  async sessionInfo(sessionId: string) {
    return sdkGetSessionInfo(sessionId);
  }

  /**
   * Transcript for activity-history reconstruction on session open. Each
   * message is stamped with its JSONL line's `timestamp` (getSessionMessages
   * drops it) so rebuilt cards show their real time.
   */
  async fetchTranscript(sessionId: string, dir?: string) {
    const [messages, timestamps] = await Promise.all([
      sdkGetSessionMessages(sessionId, dir ? { dir } : undefined),
      readTranscriptTimestamps(sessionId),
    ]);
    return withTranscriptTimestamps(messages as Array<(typeof messages)[number] & { timestamp?: string }>, timestamps);
  }

  /** Fork via SDK. Returns the new session UUID — the fork's fixed id. */
  async forkSessionById(sessionId: string, dir?: string) {
    const result = await sdkForkSession(sessionId, dir ? { dir } : undefined);
    return result.sessionId;
  }

  /** Delete via SDK. */
  async deleteSessionById(sessionId: string, dir?: string): Promise<void> {
    await sdkDeleteSession(sessionId, dir ? { dir } : undefined);
  }
}

const globalForRunner = globalThis as unknown as { __agentSdkRunner?: AgentSdkRunner };

export function getOrCreateRunner(deps: SdkRunnerDeps): AgentSdkRunner {
  if (!globalForRunner.__agentSdkRunner) {
    globalForRunner.__agentSdkRunner = new AgentSdkRunner(deps);
  }
  return globalForRunner.__agentSdkRunner;
}
