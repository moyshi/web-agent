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
import type { ActivityPayload, BackgroundTaskPayload } from "@/protocol";

import type { PermissionStore, EffectivePermissions, PermissionMode } from "./permission-store";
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
  steerActivity,
  userMessageActivity,
  type SdkEmission,
  type SdkMapperContext,
  type SdkMessageLike,
} from "./sdk-event-map";
import { buildCanvasSystemPrompt, CANVAS_BOX_AGENT_DEFINITION, buildBoxAgentPrompt } from "./system-prompt";
import { sessionThemeOrClassic } from "./themes";
import { agentCanvasRelPath } from "./canvas-files";
import { BackgroundTasks, CANVAS_BOX_AGENT } from "./background-tasks";
import { TaskTracker } from "./task-list";
import { ShellOutputs, type ShellInfo } from "./shell-outputs";
import { MAIN_BOX, boxFromSpawnPrompt } from "./box-names";
import { STOP_REASON_NOT_RENDERED, stopReasonRejected } from "./canvas-turn-tracker";
import { readTranscriptIndex, withTranscriptLineMeta } from "./transcript-timestamps";
import type { TranscriptQueue } from "./transcript-queue";
import { randomUUID } from "node:crypto";
import { AuthRefusedError, authVerdict, buildAgentEnv, describeAuthFailure, type AuthVerdict } from "./auth";
import { readSettingsEnvs } from "./connection";
import { folderKey } from "./settings-levels";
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

/** A unique activity id: `<prefix>_<ms>_<random>`. */
function newActivityId(prefix: string): string {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

/** The model label for status events: the session's pick, or the SDK's "default" row. */
function modelLabel(model: string | undefined): string {
  return model ?? DEFAULT_MODEL_VALUE;
}

/**
 * Where auto mode is unavailable (account, plan or model; live-tested on
 * SDK 0.3.317 with claude-haiku-4-5), Claude Code quietly runs the query in
 * 'default' and reports it only in system/init's `permissionMode`. The app
 * shows that as a warning instead of falling back silently. Returns null
 * when the query runs in the mode it was asked for, and when no mode was
 * chosen (`requested` undefined: Claude Code picked it, nothing to warn).
 */
export function permissionModeFallbackNotice(
  requested: string | undefined,
  init: unknown
): ActivityPayload | null {
  const actual = (init as { permissionMode?: unknown })?.permissionMode;
  if (requested !== "auto" || typeof actual !== "string" || actual === requested) return null;
  const model = (init as { model?: unknown })?.model;
  return {
    activityId: `mode_fallback_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    timestamp: new Date().toISOString(),
    kind: "warning",
    title: "Auto mode is unavailable",
    description:
      `Claude Code can't use auto mode for this account or model${typeof model === "string" ? ` (${model})` : ""}, ` +
      `so this run uses "${actual}" mode instead: tools without an Allow rule ask before they run. ` +
      `Pick another model, or choose another mode in Permissions.`,
    status: "failed",
    rawEvent: { type: "permission_mode_fallback", requested, actual, model },
  };
}

/**
 * `permissionMode` only when the user chose one. Not chosen → omitted, so
 * Claude Code picks exactly as plain Claude Code does: the loaded
 * settings' `permissions.defaultMode`, else "default" (live-tested,
 * SDK 0.3.317). Plan mode and the canvas write hook don't depend on it.
 */
export function permissionModeOption(mode: PermissionMode | undefined): Pick<Options, "permissionMode"> {
  return mode ? { permissionMode: mode } : {};
}

/**
 * Thinking text is omitted by default for current models (blocks arrive
 * with only a signature), so the Activity panel had no reasoning to show.
 * For a model that supports adaptive thinking (per `supportedModels()`),
 * ask for summaries: `{ type: "adaptive", display: "summarized" }` — the
 * same adaptive thinking Claude Code uses for it, only displayed. Other
 * models, or no model list yet, keep Claude Code's own default (no option).
 * Live-tested 2026-11-30: `settings.showThinkingSummaries` and
 * `setMaxThinkingTokens(null, "summarized")` both still gave empty text.
 */
export function thinkingOptions(
  models: ModelInfo[] | undefined,
  model: string | undefined
): Pick<Options, "thinking"> {
  const value = model && model !== DEFAULT_MODEL_VALUE ? model : DEFAULT_MODEL_VALUE;
  const info = models?.find((m) => m.value === value);
  return info?.supportsAdaptiveThinking ? { thinking: { type: "adaptive", display: "summarized" } } : {};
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
 * channel's streaming input; every method is optional so plain generator
 * mocks still work (a query is stopped by its abort controller + close).
 */
export type SdkQueryFn = (
  params: { prompt: string | AsyncIterable<SDKUserMessage>; options?: Options }
) => AsyncIterable<unknown> & {
  close?: () => void;
  getContextUsage?: (opts?: { detail?: ContextUsageDetail }) => Promise<SDKControlGetContextUsageResponse>;
  supportedModels?: () => Promise<ModelInfo[]>;
  accountInfo?: () => Promise<AccountInfo>;
  setModel?: (model?: string) => Promise<void>;
  applyFlagSettings?: (settings: { effortLevel?: EffortLevel | null }) => Promise<void>;
  /** End the current turn in place (background tasks are spared: perTaskStopAffordance). */
  interrupt?: () => Promise<void>;
  /** Stop one running task (a task_notification "stopped" follows). */
  stopTask?: (taskId: string) => Promise<void>;
};

/**
 * A new message waits on a previous query that is still finishing (input
 * ended, the CLI not done yet). Past this delay the wait is shown in the
 * Activity panel and Stop can end that query — never a silent hang.
 */
export const PREVIOUS_RUN_NOTICE_MS = 10_000;
export const WAITING_FOR_PREVIOUS_RUN = "Waiting for the previous agent run to end…";

/** Stop all: how long each background task's stop_task may take before the query is closed anyway. */
const STOP_TASK_TIMEOUT_MS = 3_000;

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
  /**
   * The "You (steered)" card of each steer the CLI has not taken yet, by
   * the steer's uuid: shown waiting until command_lifecycle reports it
   * started / completed (or the turn is over).
   */
  steerCards: Map<string, ActivityPayload>;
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
 *
 * How the query ended decides the box's end status and whether the main
 * agent still has to hear about it (end()): a turn still in flight (no
 * result yet — even the first one, before any output) is reported, never
 * dropped; between turns the box ends with its LAST turn's outcome.
 */
export const BOX_ENDED_MID_TURN = "The box agent's query ended before its turn finished.";

export type BoxQueryEnd = { kind: "streamEnd" } | { kind: "aborted" } | { kind: "threw"; message: string };

export class BoxRun {
  private phase: "turn" | "idle" | "stoppedByUser" = "turn";
  /** Outcome of the newest finished turn. */
  private lastOutcome: "completed" | "failed" = "completed";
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

  /**
   * A result: turn → idle with its outcome. True when it is reported to the
   * main agent (not after ■ / ⛔).
   */
  finishTurn(outcome: "completed" | "failed"): boolean {
    this.lastOutcome = outcome;
    if (this.phase === "turn") this.phase = "idle";
    return this.phase !== "stoppedByUser";
  }

  /**
   * The query is over: the box's end status, and the report the main agent
   * must still get (undefined = nothing new to tell it).
   */
  end(how: BoxQueryEnd): { status: "completed" | "failed" | "stopped"; wakeup?: string } {
    const midTurn = this.phase === "turn";
    if (this.phase === "turn") this.phase = "idle";
    this.input.end();
    if (this.phase === "stoppedByUser" || how.kind === "aborted") return { status: "stopped" };
    if (how.kind === "threw") return { status: "failed", wakeup: how.message };
    if (midTurn) return { status: "failed", wakeup: BOX_ENDED_MID_TURN };
    return { status: this.lastOutcome };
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
  /** Sessions whose next message waits on a finishing query → cancels that wait (close()). */
  private waitingTurns = new Map<string, () => void>();
  /** canonical session → box name → its own running box-agent query. */
  private boxRuns = new Map<string, Map<string, BoxRun>>();
  /** canonical session → the main agent's background shells (terminal boxes). */
  private shells = new Map<string, ShellOutputs>();
  constructor(private readonly deps: SdkRunnerDeps) {}

  /**
   * The env of a query running in `folder` (its cwd): project / local
   * settings.json are that folder's, as in Claude Code. Read on every query
   * (a few small files): a key saved in Settings applies to the next turn /
   * probe with no restart.
   */
  private agentEnv(folder: string): Record<string, string | undefined> {
    return buildAgentEnv(process.env, readSettingsEnvs(folder));
  }

  /** A session's folder (its cwd); unknown session → the launch folder. */
  private sessionFolder(sessionId: string): string {
    return this.deps.sessions.getSession(sessionId)?.workspacePath ?? launchDir();
  }

  /**
   * The connection settings changed (Settings page / auth screen / a
   * settings.json save): forget every folder's cached auth verdict, auth
   * gate TTL and model list, so the next check / picker load probes with
   * the new values.
   */
  connectionChanged(): void {
    this.authStatusCache.clear();
    this.authAllowedAt.clear();
    this.modelsCache.clear();
    this.modelsLists.clear();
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
    // The card first: the steer's lifecycle may clear its waiting mark.
    // Its id is derived from the uuid, so a history rebuilt from the
    // transcript (queued_command / queue-operation) keeps the same card.
    const card = steerActivity(uuid, trimmed, new Date().toISOString(), true);
    channel.steerCards.set(uuid, card);
    this.deps.events.emitActivity(sessionId, card);
    this.dispatch(channel, { type: "steer", uuid });
    // Canvas-only channel: a steer is new user input — the turn must end
    // with a re-rendered canvas, same as a fresh turn (runTurn).
    this.deps.canvasTools.markCanvasInput?.(sessionId, MAIN_BOX);
    return { steered: true };
  }

  /**
   * ■ Interrupt — the MAIN agent's current turn only (decision #14).
   * Box agents run in their OWN queries, so they are never touched.
   * Background tasks of the main query keep running too:
   *  - a turn while background tasks run → `query.interrupt()`; the query
   *    declares perTaskStopAffordance, so the CLI spares its background
   *    tasks (without it, live test 2026-11-08: interrupt KILLS them);
   *  - no turn (only background tasks) → nothing to stop;
   *  - a turn without background tasks, or a query still finishing (a new
   *    message waits on it) → the query is aborted, as before.
   */
  interrupt(sessionId: string): void {
    this.cancelQueued(sessionId);
    const channel = this.channels.get(sessionId);
    if (channel) {
      const q = channel.query;
      if (isTurnActive(channel.state) && channel.background.hasBackgroundWork() && q?.interrupt) {
        this.dispatch(channel, { type: "interruptTurn" });
        q.interrupt().catch((err: unknown) => {
          // Never a silent fallback: say so, then stop the query the old way.
          const message = err instanceof Error ? err.message : String(err);
          this.deps.events.emitActivity(sessionId, {
            activityId: newActivityId("int_err"),
            timestamp: new Date().toISOString(),
            kind: "error",
            title: "Could not stop the turn in place",
            description: `${message} — the agent's query was closed instead (its background tasks end with it).`,
            status: "failed",
            rawEvent: { type: "interrupt_failed", message },
          });
          this.dispatch(channel, { type: "abort", reason: "interrupted" });
        });
      } else if (isTurnActive(channel.state) || channel.state.phase.kind === "draining") {
        this.dispatch(channel, { type: "abort", reason: "interrupted" });
      }
    }
    // Box agents' approval cards survive ■ (they belong to other queries).
    this.deps.broker.rejectAllForSession(sessionId, "interrupted", "main");
    // The engine's own `interrupted` is a duplicate of this — the status
    // machine (Engine.setStatus) drops it. The closed channel writes nothing.
    this.deps.events.setStatus(sessionId, "interrupted", INTERRUPTED);
  }

  /** The main query's running background tasks (empty when none / no query). */
  backgroundTasks(sessionId: string): BackgroundTaskPayload[] {
    return this.channels.get(sessionId)?.background.list() ?? [];
  }

  /**
   * A background shell of the main agent (terminal boxes): its output file,
   * description and status. A shell the tracker still calls running but the
   * query no longer runs (query closed by Stop all / ⏸) is reported stopped.
   */
  shellInfo(sessionId: string, taskId: string): ShellInfo | undefined {
    const info = this.shells.get(sessionId)?.get(taskId);
    if (!info) return undefined;
    if (info.status === "running" && !this.channels.get(sessionId)?.background.has(taskId)) {
      return { ...info, status: "stopped" };
    }
    return info;
  }

  /**
   * ■ on one background task: `query.stopTask()` (a task_notification
   * "stopped" follows and removes it). False when the session's query has
   * no such running task; SDK errors are thrown to the caller.
   */
  /** A deleted session: drop what the runner keeps per session beyond its queries (call after close()). */
  forget(sessionId: string): void {
    this.shells.delete(sessionId);
  }

  async stopBackgroundTask(sessionId: string, taskId: string): Promise<boolean> {
    const channel = this.channels.get(sessionId);
    if (!channel || !channel.background.has(taskId)) return false;
    if (!channel.query?.stopTask) throw new Error("This SDK query does not support stopTask().");
    await channel.query.stopTask(taskId);
    return true;
  }

  /**
   * Stop all: every background task of the main query is stopped through
   * stop_task first (each recorded as stopped), then close() ends the turn,
   * the query and every box agent. A stop that fails or hangs is reported
   * and the close goes on — closing the query ends its tasks anyway.
   */
  async stopAll(sessionId: string): Promise<void> {
    const channel = this.channels.get(sessionId);
    const q = channel?.query;
    const tasks = channel?.background.list() ?? [];
    if (q?.stopTask && tasks.length > 0) {
      await Promise.all(
        tasks.map(async (t) => {
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            await Promise.race([
              q.stopTask!(t.taskId),
              new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error("no answer within 3 s")), STOP_TASK_TIMEOUT_MS);
              }),
            ]);
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            this.deps.events.emitActivity(sessionId, {
              activityId: newActivityId("stop_task_err"),
              timestamp: new Date().toISOString(),
              kind: "warning",
              title: `Background task not stopped by itself: ${t.description || t.taskId}`,
              description: `${message} — it ends with the agent's query.`,
              status: "failed",
              rawEvent: { type: "stop_task_failed", taskId: t.taskId, message },
            });
          } finally {
            if (timer) clearTimeout(timer);
          }
        })
      );
    }
    this.close(sessionId);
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
    // A message waiting on a finishing query is cancelled too (visibly).
    this.waitingTurns.get(sessionId)?.();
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
      activityId: newActivityId("box_in"),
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
      ...this.thinkingFor(session?.model, session?.workspacePath ?? launchDir()),
      includePartialMessages: false,
      persistSession: false,
      ...permissionModeOption(effective.mode),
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
      env: this.agentEnv(session?.workspacePath ?? launchDir()),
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
          activityId: newActivityId("box_wake_cancel"),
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
      let ending: BoxQueryEnd;
      try {
        await this.assertAuthAllowed(this.sessionFolder(sessionId));
        run.input.push(prompt);
        const options = this.buildBoxOptions(sessionId, box, run.abort);
        const q = this.queryFn({ prompt: run.input, options });
        const ctx: SdkMapperContext = {
          nextActivityId: () => newActivityId("box_act"),
        };
        let modeChecked = false;
        const tasks = this.taskMirror(sessionId, box);
        for await (const msg of q) {
          tasks(msg);
          const m = msg as { type?: string; subtype?: string; result?: string; is_error?: boolean };
          if (!modeChecked && m.type === "system" && m.subtype === "init") {
            modeChecked = true;
            const notice = permissionModeFallbackNotice(options.permissionMode, msg);
            if (notice) this.deps.events.emitActivity(sessionId, { ...notice, box });
          }
          if (m.type === "result") {
            // A box result never drives the main status pill.
            const outcome = isErrorResult(m) ? "failed" : "completed";
            if (run.finishTurn(outcome)) this.wakeMainWithBoxReport(sessionId, box, outcome, m.result ?? "");
            continue;
          }
          if (m.type === "assistant" || (m.type === "system" && m.subtype === "init")) {
            // A turn is running (e.g. a steer that missed the last tool
            // boundary runs as a turn of its own after the result).
            run.beginTurn();
          }
          for (const emission of mapSdkMessage(msg as SdkMessageLike, ctx)) {
            if (emission.kind !== "activity") continue;
            // Tagged with its box: the activity panel shows it only in
            // the box's own tab and in All (never in Main).
            this.deps.events.emitActivity(sessionId, { ...emission.payload, box });
          }
        }
        ending = run.abort.signal.aborted ? { kind: "aborted" } : { kind: "streamEnd" };
      } catch (err) {
        ending = run.abort.signal.aborted
          ? { kind: "aborted" }
          : { kind: "threw", message: err instanceof Error ? err.message : String(err) };
      }
      const { status, wakeup } = run.end(ending);
      const map = this.boxRuns.get(sessionId);
      if (map?.get(box) === run) map.delete(box);
      if (map?.size === 0) this.boxRuns.delete(sessionId);
      // A replacement run already owns the box → leave it bound.
      if (!map?.has(box)) this.deps.events.endBox?.(sessionId, box, status);
      if (wakeup !== undefined) this.wakeMainWithBoxReport(sessionId, box, status, wakeup);
    })();
  }

  /** True while a main turn is in flight for the session. */
  isRunning(sessionId: string): boolean {
    const channel = this.channels.get(sessionId);
    return !!channel && isTurnActive(channel.state);
  }

  /** True while background tasks (agents, shells, …) keep the session's query alive. */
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
    let wasCurrent = false;
    if (isClosed(state) && this.channels.get(channel.key) === channel) {
      this.channels.delete(channel.key);
      wasCurrent = true;
    }
    for (const effect of effects) this.runEffect(channel, effect);
    // The turn is over: a steer still marked waiting was answered with it
    // (or, when the query was stopped, never delivered).
    if (!isTurnActive(state) && channel.steerCards.size > 0) {
      this.settleSteerCards(channel, state.phase.kind === "closed" && state.phase.reason !== "finished");
    }
    // The query is gone: so are its background tasks.
    if (wasCurrent && channel.background.hasBackgroundWork()) {
      channel.background = new BackgroundTasks();
      this.deps.events.setBackgroundTasks?.(channel.key, []);
    }
  }

  /** Clears the waiting mark of every steer card left on the channel. */
  private settleSteerCards(channel: Channel, undelivered: boolean): void {
    for (const card of channel.steerCards.values()) {
      this.deps.events.emitActivity(
        channel.key,
        undelivered ? { ...card, waiting: false, status: "cancelled" } : { ...card, waiting: false }
      );
    }
    channel.steerCards.clear();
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
          activityId: newActivityId("err"),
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
      ...this.thinkingFor(session?.model, session?.workspacePath ?? launchDir()),
      ...(mode === "resume" ? { resume: sessionId } : { sessionId }),
      includePartialMessages: true,
      // The Activity panel stops each background task itself (stop_task),
      // so ■ on a turn spares them (interrupt()).
      perTaskStopAffordance: true,
      ...permissionModeOption(effective.mode),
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
      env: this.agentEnv(session?.workspacePath ?? launchDir()),
    };
  }

  /**
   * Live task list: one tracker per query, seeded from `agentDir`'s saved
   * list. Every SDK message goes through it; a changed list (TodoWrite /
   * Task tools of this agent) is handed to the canvas port.
   */
  private taskMirror(sessionId: string, agentDir: string): (msg: unknown) => void {
    const port = this.deps.canvasTools;
    if (!port.setAgentTasks) return () => {};
    const tracker = new TaskTracker(port.agentTasks?.(sessionId, agentDir) ?? []);
    return (msg) => {
      const next = tracker.observe(msg);
      if (!next) return;
      try {
        port.setAgentTasks?.(sessionId, agentDir, next);
      } catch (err) {
        // A mirror failure never breaks the agent's stream.
        console.warn(`[sdk-runner] task list not mirrored (${agentDir}):`, err);
      }
    };
  }

  /** Activities + transcript start (the channel machine owns every main status). */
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
    // The SDK does not echo streaming input: the user's bubble is emitted here.
    this.deps.events.emitActivity(
      sessionId,
      userMessageActivity(
        `user_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        text,
        new Date().toISOString()
      )
    );
    const live = this.channels.get(sessionId);
    if (live && acceptsTurn(live.state) && !live.input.isEnded) {
      const settled = new Promise<void>((resolve) => live.turnWaiters.push(resolve));
      this.dispatch(live, { type: "userTurn" });
      live.input.push(text);
      return settled;
    }
    // A draining query (input ended, the CLI finishing an extra turn)
    // still writes this session's status: let it finish first, so two
    // queries never run for one session — visibly when it takes long.
    if (live) await this.waitForPreviousRun(sessionId, live);
    return this.openChannel(sessionId, text);
  }

  /**
   * Waits for a finishing query before a new one opens. Quick (the usual
   * case) → silent. Past PREVIOUS_RUN_NOTICE_MS → an Activity line says so
   * and the status is running, so ■ is usable: it aborts that query
   * (interrupt() → draining) and this message then goes on. Stop all
   * (close()) cancels the message instead (TurnCancelledError, shown).
   * Nothing is killed or retried automatically.
   */
  private async waitForPreviousRun(sessionId: string, live: Channel): Promise<void> {
    let cancel!: () => void;
    const cancelled = new Promise<"cancelled">((resolve) => (cancel = () => resolve("cancelled")));
    const done = live.done.then(() => "done" as const);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const slow = new Promise<"slow">((resolve) => (timer = setTimeout(() => resolve("slow"), PREVIOUS_RUN_NOTICE_MS)));
    this.waitingTurns.set(sessionId, cancel);
    let notice: ActivityPayload | undefined;
    try {
      let outcome = await Promise.race([done, slow, cancelled]);
      if (outcome === "slow") {
        notice = {
          activityId: newActivityId("wait_prev"),
          timestamp: new Date().toISOString(),
          kind: "warning",
          title: WAITING_FOR_PREVIOUS_RUN,
          description:
            "Your message is sent as soon as the previous run of the agent ends. " +
            "Stop ends that run now and sends it; Stop all cancels it.",
          status: "running",
          rawEvent: { type: "waiting_previous_run" },
        };
        this.deps.events.emitActivity(sessionId, notice);
        this.deps.events.setStatus(sessionId, "running", WAITING_FOR_PREVIOUS_RUN, live.model);
        outcome = await Promise.race([done, cancelled]);
      }
      if (outcome === "cancelled") {
        if (notice) this.deps.events.emitActivity(sessionId, { ...notice, status: "cancelled" });
        this.deps.events.emitActivity(sessionId, {
          activityId: newActivityId("wait_prev_cancel"),
          timestamp: new Date().toISOString(),
          kind: "error",
          title: "Message not delivered",
          description: "Stop all ended the previous run before this message was sent to the agent.",
          status: "failed",
          rawEvent: { type: "waiting_previous_run_cancelled" },
        });
        throw new TurnCancelledError("Stop all cancelled this message while it waited for the previous run.");
      }
      if (notice) this.deps.events.emitActivity(sessionId, { ...notice, status: "completed" });
    } finally {
      if (timer) clearTimeout(timer);
      if (this.waitingTurns.get(sessionId) === cancel) this.waitingTurns.delete(sessionId);
    }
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
      steerCards: new Map(),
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
      await this.assertAuthAllowed(this.sessionFolder(sessionId));
      channel.input.push(text);
      const options = this.buildOptions(sessionId, mode, channel.abort);
      const q = this.queryFn({ prompt: channel.input, options });
      channel.query = q;
      let modeChecked = false;

      const ctx: SdkMapperContext = {
        nextActivityId: () => newActivityId("sdk_act"),
      };
      const tasks = this.taskMirror(sessionId, MAIN_BOX);

      for await (const msg of q) {
        // ⏸ / ⛔ closed this channel: nothing of the old query may reach the
        // session any more (the next turn may already run on a new channel).
        if (isClosed(channel.state)) break;
        const m = msg as RawChannelMessage;
        tasks(msg);

        if (m.type === "command_lifecycle") {
          // The CLI took a steer (started / folded in) or dropped it: its
          // card loses the waiting mark.
          const card = m.command_uuid ? channel.steerCards.get(m.command_uuid) : undefined;
          if (card && (m.state === "started" || m.state === "completed" || m.state === "cancelled")) {
            channel.steerCards.delete(m.command_uuid!);
            this.deps.events.emitActivity(channel.key, {
              ...card,
              waiting: false,
              ...(m.state === "cancelled" ? { status: "cancelled" as const } : {}),
            });
          }
          this.dispatch(channel, { type: "lifecycle", uuid: m.command_uuid, state: m.state });
          continue;
        }

        if (!modeChecked && m.type === "system" && (m as { subtype?: string }).subtype === "init") {
          modeChecked = true;
          const actual = (m as { permissionMode?: unknown }).permissionMode;
          if (typeof actual === "string") this.deps.events.reportPermissionMode?.(channel.key, actual);
          const notice = permissionModeFallbackNotice(options.permissionMode, msg);
          if (notice) this.deps.events.emitActivity(channel.key, notice);
        }
        this.applyEmissions(channel.key, mapSdkMessage(msg as SdkMessageLike, ctx));
        // Background tasks (box agents run as their own queries): the page's list.
        if (channel.background.observe(msg)) {
          this.deps.events.setBackgroundTasks?.(channel.key, channel.background.list());
        }
        // Background shells → terminal boxes (data-canvas-shell).
        let shells = this.shells.get(channel.key);
        if (!shells) this.shells.set(channel.key, (shells = new ShellOutputs()));
        shells.observe(msg);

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

  // Per folder (folderKey): a folder's project / local settings.json env can
  // point at another key or gateway, so verdicts and model lists differ.
  private modelsCache = new Map<string, Promise<ModelInfo[]>>();
  /** Resolved model lists (set once a probe succeeds), read synchronously by thinkingFor. */
  private modelsLists = new Map<string, ModelInfo[]>();
  /** The latest list loaded in any folder: thinkingFor's fallback. */
  private lastModelsList?: ModelInfo[];

  /**
   * thinkingOptions() for a query being built in `folder`. Never waits and
   * never probes: it reads the list the model picker already loaded through
   * supportedModels() (/api/models on page load), that folder's or else the
   * latest one. Not loaded yet → this query runs on Claude Code's default
   * display.
   */
  private thinkingFor(model: string | undefined, folder: string): Pick<Options, "thinking"> {
    return thinkingOptions(this.modelsLists.get(folderKey(folder)) ?? this.lastModelsList, model);
  }

  /**
   * The model list Claude Code's `/model` shows for a session in `folder`:
   * `supportedModels()` of a short-lived query with no input message (no
   * tokens, nothing persisted), closed right after. Cached per folder until
   * the connection changes; a failure is not cached.
   */
  supportedModels(folder: string = launchDir()): Promise<ModelInfo[]> {
    const key = folderKey(folder);
    let cached = this.modelsCache.get(key);
    if (!cached) {
      const probe: Promise<ModelInfo[]> = this.withProbeQuery("supportedModels", (q) => q.supportedModels?.(), folder).then(
        (list) => {
          if (this.modelsCache.get(key) === probe) this.modelsLists.set(key, list);
          this.lastModelsList = list;
          return list;
        },
        (err) => {
          if (this.modelsCache.get(key) === probe) this.modelsCache.delete(key);
          throw err;
        }
      );
      cached = probe;
      this.modelsCache.set(key, cached);
    }
    return cached;
  }

  /**
   * Whether web-agent may run in `folder` with the machine's credentials
   * (auth.ts): `accountInfo()` of a short-lived probe query (~1s, no
   * tokens), with that folder's settings.json env. Not cached, so a reload
   * after setting a key sees the new state.
   */
  async authStatus(folder: string = launchDir()): Promise<AuthVerdict & { email?: string }> {
    const info = await this.withProbeQuery("accountInfo", (q) => q.accountInfo?.(), folder);
    const verdict = authVerdict(info, this.agentEnv(folder));
    return { ...verdict, ...(info.email ? { email: info.email } : {}) };
  }

  private authStatusCache = new Map<string, Promise<AuthVerdict & { email?: string }>>();

  /**
   * `authStatus(folder)` for the UI, cached per folder for the server run
   * (dropped by connectionChanged): the probe spawns Claude Code (~740 ms),
   * too slow to pay on every page load. Concurrent callers share one
   * in-flight probe. A verdict (allowed or refused) stays until `refresh`
   * (the not-logged-in screen's Recheck); a probe that throws is not
   * cached, and its error reaches the caller. The query gate
   * (assertAuthAllowed) does not use this.
   */
  cachedAuthStatus(opts: { refresh?: boolean; folder?: string } = {}): Promise<AuthVerdict & { email?: string }> {
    const folder = opts.folder ?? launchDir();
    const key = folderKey(folder);
    let cached = this.authStatusCache.get(key);
    if (!cached || opts.refresh) {
      const probe: Promise<AuthVerdict & { email?: string }> = this.authStatus(folder).catch((err) => {
        if (this.authStatusCache.get(key) === probe) this.authStatusCache.delete(key);
        throw err;
      });
      cached = probe;
      this.authStatusCache.set(key, cached);
    }
    return cached;
  }

  /** When the auth gate last allowed a query, per folder (credentials rarely change mid-run). */
  private authAllowedAt = new Map<string, number>();
  private static readonly AUTH_ALLOWED_TTL_MS = 5 * 60_000;

  /**
   * Checked before every query starts (turns and box agents) in the
   * session's folder, so web-agent never runs on a Claude subscription (or
   * with no auth).
   */
  private async assertAuthAllowed(folder: string): Promise<void> {
    const key = folderKey(folder);
    if (Date.now() - (this.authAllowedAt.get(key) ?? 0) < AgentSdkRunner.AUTH_ALLOWED_TTL_MS) return;
    const verdict = await this.authStatus(folder);
    if (!verdict.allowed) throw new AuthRefusedError(verdict);
    this.authAllowedAt.set(key, Date.now());
  }

  /**
   * Runs one control request on a query with no input message (no tokens,
   * nothing persisted), closed right after. `use` returns undefined when
   * the query lacks the method → an error naming it. Options default to a
   * bare query in `folder` with no settings sources (its settings.json env
   * is applied by agentEnv, so the probe sees what a turn there sees).
   */
  private async withProbeQuery<T>(
    method: string,
    use: (q: ReturnType<SdkQueryFn>) => Promise<T> | undefined,
    folderOrOptions: string | ((abort: AbortController) => Options) = launchDir()
  ): Promise<T> {
    const makeOptions =
      typeof folderOrOptions === "function"
        ? folderOrOptions
        : (abortController: AbortController): Options => ({
            cwd: folderOrOptions,
            persistSession: false,
            settingSources: [],
            abortController,
            env: this.agentEnv(folderOrOptions),
          });
    const abort = new AbortController();
    const input = new InputQueue();
    const q = this.queryFn({ prompt: input, options: makeOptions(abort) });
    try {
      const pending = use(q);
      if (!pending) throw new Error(`This SDK query does not support ${method}().`);
      // Drain the (empty) stream so the probe's messages never back up.
      void (async () => {
        try {
          for await (const _ of q) {
            // ignore
          }
        } catch {}
      })();
      return await pending;
    } finally {
      input.end();
      abort.abort();
      try {
        q.close?.();
      } catch {}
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

    await this.assertAuthAllowed(this.sessionFolder(sessionId));
    const started = this.deps.sessions.getSession(sessionId)?.started !== false;
    return this.withProbeQuery(
      "getContextUsage",
      (q) => q.getContextUsage?.({ detail }),
      (abort) => {
        const options: Options = {
          ...this.buildOptions(sessionId, started ? "resume" : "start", abort),
          persistSession: false,
          includePartialMessages: false,
        };
        if (!started) delete options.sessionId;
        return options;
      }
    );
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
   * message gets its JSONL line's `timestamp` and `error` back
   * (getSessionMessages drops both) so rebuilt cards show their real time
   * and API errors stay red. `queue` = Claude Code's queue records (also
   * dropped): delivered steers + messages still waiting (transcript-queue.ts).
   */
  async fetchTranscript(sessionId: string, dir?: string): Promise<{ messages: unknown[]; queue: TranscriptQueue }> {
    const [messages, index] = await Promise.all([
      sdkGetSessionMessages(sessionId, dir ? { dir } : undefined),
      readTranscriptIndex(sessionId),
    ]);
    return {
      messages: withTranscriptLineMeta(
        messages as Array<(typeof messages)[number] & { timestamp?: string; error?: unknown }>,
        index.lines
      ),
      queue: index.queue,
    };
  }

  /**
   * Steers of the live query the CLI has not taken yet (text → uuid), so a
   * history rebuilt mid-turn shows each one under its live card's id.
   */
  waitingSteers(sessionId: string): Array<{ uuid: string; text: string }> {
    const channel = this.channels.get(sessionId);
    if (!channel) return [];
    return [...channel.steerCards].map(([uuid, card]) => ({ uuid, text: card.description ?? "" }));
  }

  /** True while the session has a live main query (its queued messages can still be delivered). */
  hasLiveQuery(sessionId: string): boolean {
    return this.channels.has(sessionId);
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
