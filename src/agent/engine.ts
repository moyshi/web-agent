/**
 * Agent Layer: Engine (part ③ — the adapter dissolved into src/agent)
 *
 * The facade the routes talk to. Implements the three ports sdk-runner
 * depends on (SdkEventPort · CanvasToolPort · SessionConfigPort) and keeps
 * every route-facing method name the retired adapter exposed, so routes
 * only change import paths:
 *
 *   canonical · subscribe · submitUserInput · interruptSession ·
 *   resolveDecision · rebuildCanvasFromTranscript · submitSlideAction ·
 *   createBootstrapEnvelope · setCanvasViewport · getCanvasViewport ·
 *   executeCanvasTool
 *
 * Live canvas (part ④): rendering is NOT a tool. The agent writes
 * <workspacePath>/.claude/web-agent/canvas/<sessionDir>/<agentDir>/main.html|.tsx
 * (one namespace per session, keyed by its stable id — see canvasSessionDir); the
 * canvas watcher re-validates on save and emits tree.snapshot {reason:
 * "save"} through the EventHub. Bootstrap/refresh reads the entry file
 * from disk; a missing entry renders the welcome slide. ONE canvas tool:
 * run_js() (code in the session's live page — RunJsBroker, 10s). No
 * blocking tool: a slide action is the agent's next user message (main or
 * box: a new turn when idle, a steer when busy).
 *
 * One live page per session (live-page.ts): only it holds the SSE stream;
 * routes check isLivePage() before taking its submits, decisions and
 * run_js replies.
 */

import type {
  ActivityPayload,
  BackgroundTaskPayload,
  BoxStatePayload,
  ComponentTree,
  Envelope,
  NativeSessionStatus,
  ServerEvent,
  SessionBootstrapPayload,
  StatusDecision,
} from "@/protocol";
import { applyStatus, isWorking } from "@/protocol";
import { getSessionReplayBuffer } from "@/transport/replay-buffer";
import fs from "fs";
import path from "path";
import { isDeepStrictEqual } from "util";
import { NotFoundError } from "@/shared/errors";
import { mergeStatePatch, readCanvasStateFile, writeCanvasStateFile } from "./canvas-state-file";
import { TASKS_KEY, parseTaskList, tasksStatePatch, withoutHostKeys, type TaskItem } from "./task-list";
import { SessionStore, defaultSessionManager } from "./session-store";
import type { SessionInfo } from "./session-store";
import { canvasSessionDir, sessionCanvasRoot } from "./canvas-files";
import { sessionUploadsDir } from "./uploads";
import {
  getDefaultPermissionStore,
  type PermissionStore,
  type EffectivePermissions,
} from "./permission-store";
import { PermissionBroker, type PermissionDecisionInput } from "./permission-broker";
import { AgentSdkRunner, isSdkSessionUuid } from "./sdk-runner";
import { DEFAULT_MODEL_VALUE, writeModelPrefs, type EffortLevel } from "./claude-settings";
import type { SdkEventPort, CanvasToolPort, SessionConfigPort } from "./ports";
import { EnvelopeFactory, type ServerEventType, type ServerEventOf } from "./envelope-factory";
import { EventHub, ActivityLog, keepBoxActivities } from "./event-hub";
import { CanvasStateStore } from "./canvas-state";
import { slideActionPrompt, type SlideActionPayload } from "./slide-action";
import { CanvasToolDispatcher } from "./canvas-dispatcher";
import {
  buildCanvasEntryTree,
  canvasWatcherManager,
  defaultCanvasWatcherManager,
} from "./canvas-watcher";
import { buildWelcomeTree } from "./welcome-slide";
import { MAIN_BOX, isValidBoxName } from "./box-names";
import type { BoxEndStatus } from "./canvas-state";
import { buildIframeDocument } from "@/renderer/iframe-document";
import { reconstructActivities, type TranscriptMessage } from "./canvas-replay";
import { WorkingPeriods } from "./working-period";
import { launchDir } from "./app-paths";
import { forgetActivityPanelSession } from "./app-prefs";
import { migrateLegacySidecars } from "./session-migration";
import { CanvasTurnTracker, type CanvasTurnState } from "./canvas-turn-tracker";
import { RunJsBroker } from "./run-js";
import type { ShellStatus } from "./shell-outputs";
import { findShellOutputFile } from "./shell-output-file";
import { LivePages } from "./live-page";
import type { RunJsResult } from "@/protocol";
import {
  SessionListFeed,
  sidebarStatus,
  type SessionListChange,
  type SidebarSession,
  type SidebarStatus,
} from "./session-list";
import { SessionIndex } from "./session-index";
import { watchTranscripts } from "./session-index-watcher";
import { projectsRoot, statTranscript } from "./transcript-timestamps";

/** The main agent's canvas dir: <workspace>/.claude/web-agent/canvas/<sessionDir>/main/. */
export const MAIN_AGENT_DIR = "main";

export class Engine implements SdkEventPort, CanvasToolPort, SessionConfigPort {
  public readonly permissionStore: PermissionStore;
  public readonly broker: PermissionBroker;
  public readonly runner: AgentSdkRunner;
  public readonly sessionManager: SessionStore;
  /** App-wide session-list changes (sidebar live stream). */
  public readonly sessionList = new SessionListFeed();

  private readonly factory = new EnvelopeFactory();
  private readonly hub: EventHub;
  private readonly activityLog = new ActivityLog();
  private readonly canvas = new CanvasStateStore();
  private readonly dispatcher: CanvasToolDispatcher;
  /** Main agent's working-period start per session (D7 pill timer). */
  private readonly workingPeriods = new WorkingPeriods();
  /** Canvas-only channel: valid / rejected saves per agent dir since its last input. */
  private readonly turns = new CanvasTurnTracker();
  /** run_js: pending requests (10s budget). */
  private readonly runJsBroker = new RunJsBroker();
  /** The one live page of each session (lazy: an engine kept across dev reloads gets one too). */
  public get pages(): LivePages {
    return (this._pages ??= new LivePages());
  }
  private _pages?: LivePages;
  /**
   * Submits still waiting for their agent, per session: agent dir → pending
   * text. Cleared by that agent's next valid save (main also by its turn
   * end, a box by its end). A page that opens mid-turn locks with it.
   */
  private get pendingSubmits(): Map<string, Map<string, string>> {
    return (this._pendingSubmits ??= new Map());
  }
  private _pendingSubmits?: Map<string, Map<string, string>>;
  /** Revision of the main canvas's newest VALID save, per session (run_js waits for it). */
  private readonly mainSaveRevision = new Map<string, number>();

  constructor(
    sessionManager: SessionStore = defaultSessionManager,
    permissionStore: PermissionStore = getDefaultPermissionStore(),
    runnerOverride?: AgentSdkRunner
  ) {
    this.sessionManager = sessionManager;
    this.permissionStore = permissionStore;
    this.hub = new EventHub();

    this.broker = new PermissionBroker({
      store: permissionStore,
      emitRequest: (sessionId, payload) => {
        this.broadcast(sessionId, this.envelope(sessionId, "permission.request", payload));
        this.publishListStatus(sessionId);
      },
      emitResolved: (sessionId, payload) => {
        this.broadcast(sessionId, this.envelope(sessionId, "permission.resolved", payload));
        this.publishListStatus(sessionId);
      },
    });

    this.dispatcher = new CanvasToolDispatcher({
      state: this.canvas,
      events: this,
      turns: this.turns,
      runJs: (sessionId, box, code) => this.runJs(sessionId, box, code),
    });

    this.runner =
      runnerOverride ??
      new AgentSdkRunner({
        events: this,
        canvasTools: this,
        sessions: this,
        store: permissionStore,
        broker: this.broker,
      });
  }

  // ------------------------------------------------------------- id plumbing

  /**
   * Session ids are stable (minted as UUIDs and handed to the SDK, never
   * adopted or aliased), so the canonical id IS the id. Kept as the single
   * id-normalization seam the routes call.
   */
  public canonical(sessionId: string): string {
    return sessionId;
  }

  /**
   * Resolves any client-supplied id (session id or native- id) to the
   * stored session WITHOUT fabricating one — the canvas file route and
   * session delete both need the real record (and its workspacePath).
   */
  public resolveSession(rawId: string): SessionInfo | undefined {
    const stripped = rawId.replace(/^native-/, "");
    return (
      this.sessionManager.findSession(rawId) ??
      this.sessionManager.findSession(stripped) ??
      this.sessionManager.getByNativeSessionId(`native-${stripped}`)
    );
  }

  /**
   * Entry point for a client opening a session (SSE connect). Valid ids:
   *  - one we created (sidecar), or
   *  - one with an SDK transcript, e.g. started by the plain `claude` CLI
   *    and opened from the sessions list → registered from the transcript
   *    (its cwd, started: true).
   * Anything else is NotFoundError("Unknown session …") — never made up.
   */
  public async openSession(sessionId: string): Promise<SessionInfo> {
    const known = this.resolveSession(sessionId);
    if (known) return known;
    // Only a UUID can have a transcript. The SDK answers a missing one with
    // undefined; anything it throws (e.g. an unreadable file) surfaces.
    const info = isSdkSessionUuid(sessionId) ? await this.runner.sessionInfo(sessionId) : undefined;
    if (!info) throw new NotFoundError(`Unknown session ${sessionId}`);
    // Opened by URL before the sidebar ran: its folder may still hold a
    // legacy sidecar (model, effort, …) — copy it in first.
    this.migrateLegacy([info.cwd]);
    const migrated = this.resolveSession(info.sessionId);
    if (migrated) {
      this.publishListRow(migrated.sessionId, "new");
      return migrated;
    }
    const registered = this.sessionManager.registerSession(info.sessionId, {
      workspacePath: info.cwd || launchDir(),
      started: true,
    });
    // It now has a web-agent record → it is a sidebar row.
    this.publishListRow(registered.sessionId, "new");
    return registered;
  }

  // -------------------------------------------------------- SdkEventPort impl

  // Emits never create a record: an event for an unknown (e.g. just
  // deleted) session is dropped instead of resurrecting it.

  public emitActivity(sessionId: string, payload: ActivityPayload): void {
    const canonical = this.canonical(sessionId);
    const session = this.sessionManager.findSession(canonical);
    if (!session) return;
    this.broadcast(canonical, this.factory.build(canonical, session.nativeSessionId, "activity.append", payload));
    this.activityLog.upsert(canonical, payload);
  }

  /**
   * THE single writer of the MAIN agent's status (runner, interrupt) —
   * box agents never write one. The transition is checked by
   * the shared machine (applyStatus):
   *  - duplicate (same status again, e.g. the runner's and the engine's
   *    `interrupted`) → nothing happens: one broadcast per transition;
   *  - illegal (e.g. a stale `completed` after `interrupted`) → reported
   *    as an error and not applied;
   *  - apply → stored on the session (bootstrap reads it), working period
   *    updated, session.status broadcast, sidebar told.
   * An unknown (e.g. just deleted) session is never resurrected.
   */
  public setStatus(
    sessionId: string,
    next: NativeSessionStatus,
    message?: string,
    model?: string
  ): StatusDecision {
    const canonical = this.canonical(sessionId);
    const session = this.sessionManager.findSession(canonical);
    if (!session) return { kind: "rejected", reason: `unknown session ${canonical}` };
    const decision = applyStatus(session.status, next);
    if (decision.kind === "rejected") {
      console.error(`[engine] session ${canonical}: ${decision.reason} — not applied`);
      return decision;
    }
    if (decision.kind === "duplicate") return decision;

    this.workingPeriods.observe(canonical, next);
    this.sessionManager.updateSessionStatus(canonical, next);
    this.publishStatus(canonical, message, model);
    this.publishListStatus(canonical);
    // A turn ended → the row's title (auto summary) and last activity moved.
    if (!isWorking(next)) {
      this.clearPendingSubmit(canonical, MAIN_BOX); // the page unlocks at turn end too
      this.publishListRow(canonical, "done");
      this.stampActivityHistory(canonical);
    }
    return decision;
  }

  /**
   * The main query's running background tasks changed → the page's
   * Background strip (replayable; the bootstrap carries the current list).
   */
  public setBackgroundTasks(sessionId: string, tasks: BackgroundTaskPayload[]): void {
    const canonical = this.canonical(sessionId);
    const session = this.sessionManager.findSession(canonical);
    if (!session) return;
    this.broadcast(
      canonical,
      this.factory.build(canonical, session.nativeSessionId, "session.background_tasks", { tasks })
    );
  }

  /** Permission mode the session's latest main query reported in system/init. */
  private reportedModes = new Map<string, string>();

  public reportPermissionMode(sessionId: string, mode: string): void {
    const canonical = this.canonical(sessionId);
    if (!this.sessionManager.findSession(canonical)) return;
    if (this.reportedModes.get(canonical) === mode) return;
    this.reportedModes.set(canonical, mode);
    this.publishStatus(canonical);
  }

  /**
   * The user saved permissions: the header shows the chosen mode at once
   * (the next query's init reports the real one again). Session scope →
   * that session; global → every session that follows the global mode
   * (no mode of its own). Only sessions with a page open get a status.
   */
  public permissionsChanged(sessionId?: string): void {
    const targets = sessionId
      ? [this.canonical(sessionId)]
      : this.sessionManager
          .listSessions()
          .map((s) => s.sessionId)
          .filter((id) => this.permissionStore.getSessionOverride(id)?.mode === undefined);
    for (const canonical of targets) {
      this.reportedModes.delete(canonical);
      if (this.hub.subscriberCount(canonical) > 0) this.publishStatus(canonical);
    }
  }

  /**
   * The mode actually in effect, as Claude Code reported it for the latest
   * query (undefined before the first query of this server run).
   */
  public permissionModeInEffect(sessionId: string): string | undefined {
    return this.reportedModes.get(this.canonical(sessionId));
  }

  /**
   * What the header shows: the reported mode in effect; before any query,
   * the chosen mode (undefined when none is chosen: Claude Code picks).
   */
  private displayedPermissionMode(canonical: string): string | undefined {
    return this.reportedModes.get(canonical) ?? this.permissionStore.resolveEffective(canonical).mode;
  }

  /** Broadcasts the session's CURRENT status (no transition) — e.g. after a model change. */
  private publishStatus(canonical: string, message?: string, model?: string): void {
    const session = this.sessionManager.findSession(canonical);
    if (!session) return;
    this.broadcast(
      canonical,
      this.factory.build(canonical, session.nativeSessionId, "session.status", {
        nativeStatus: session.status,
        message,
        model: model ?? session.model,
        permissionMode: this.displayedPermissionMode(canonical),
        ...this.startedAtField(canonical, session.status),
      })
    );
  }

  /** `startedAt` is sent only while working. */
  private startedAtField(canonical: string, status: NativeSessionStatus): { startedAt?: string } {
    const startedAt = isWorking(status) ? this.workingPeriods.get(canonical) : undefined;
    return startedAt ? { startedAt } : {};
  }

  // ------------------------------------------------- session history sidebar

  /** Sidebar dot for a session: an open approval card wins (amber), else its main status. */
  public sidebarStatus(sessionId: string): SidebarStatus {
    if (this.broker.pendingCount(sessionId) > 0) return "waiting";
    return sidebarStatus(this.sessionManager.getSession(sessionId)?.status);
  }

  /**
   * The sidebar rows in memory (session-index.ts). Lazy so an engine kept
   * across dev reloads (globalThis) gets one too.
   */
  public get sessionIndex(): SessionIndex {
    return (this._sessionIndex ??= new SessionIndex({
      listSessions: async () => {
        const all = await this.runner.listAllSessions();
        // Legacy per-project sidecars → central dir, before records are looked up (once, with the build).
        this.migrateLegacy(all.map((s) => s.cwd));
        return all;
      },
      sessionInfo: (id) => this.runner.sessionInfo(id),
      findRecord: (id) => this.sessionManager.findRecord(id),
      status: (id) => this.sidebarStatus(id),
    }));
  }
  private _sessionIndex?: SessionIndex;
  private stopTranscriptWatch?: () => void;

  /**
   * A page is loading: build the session index in the background (once)
   * and start watching transcripts for changes made outside the app.
   */
  public startSessionIndex(): void {
    this.sessionIndex.warm();
    this.stopTranscriptWatch ??= watchTranscripts(projectsRoot(), (id) => this.onTranscriptChanged(id));
  }

  /** A transcript changed on disk (watcher): refresh that row unless this app's own turn is writing it. */
  private onTranscriptChanged(sessionId: string): void {
    if (!this.sessionIndex.isBuilt) return; // the build reads it fresh
    const live = this.sessionManager.getSession(sessionId);
    if (live && isWorking(live.status)) return; // its turn end refreshes the row
    if (!this.sessionIndex.has(sessionId) && !this.sessionManager.findRecord(sessionId)) return; // terminal-only
    this.publishListRow(sessionId, "done");
  }

  /** Every web-agent session in Claude Code's own session list (all folders), from memory. */
  public async listSidebarSessions(): Promise<SidebarSession[]> {
    await this.sessionIndex.ready();
    return this.sessionIndex.snapshot();
  }

  /** Copies legacy per-project sidecars (session-migration.ts); the launch folder is always a candidate. */
  private migrateLegacy(folders: Array<string | undefined>): void {
    migrateLegacySidecars([launchDir(), ...folders], { centralDir: this.sessionManager.sidecarDir });
  }

  private publishListStatus(sessionId: string): void {
    if (this.sessionList.size === 0) return;
    this.sessionList.publish({ kind: "status", sessionId, status: this.sidebarStatus(sessionId) });
  }

  /**
   * Refreshes the session's row in the index (SDK getSessionInfo) and
   * pushes it. No transcript / no summary yet → nothing to push (the row
   * appears with its first turn). Index not built and no sidebar listening
   * → nothing to do (the build reads it fresh).
   */
  public publishListRow(sessionId: string, change: SessionListChange): void {
    if (!this.sessionIndex.isBuilt && this.sessionList.size === 0) return;
    void this.sessionIndex
      .refresh(sessionId)
      .then((row) => {
        if (row && this.sessionList.size > 0) this.sessionList.publish({ kind: "upsert", change, session: row });
      })
      .catch((err) => console.warn("[engine] sidebar row refresh failed", err));
  }

  /** Claude Code's own rename for a web-agent session; pushed live to every sidebar. */
  public async renameSession(sessionId: string, title: string): Promise<void> {
    const session = this.sessionManager.requireSession(this.canonical(sessionId));
    await this.runner.renameSessionById(session.sessionId, title, session.workspacePath);
    this.publishListRow(session.sessionId, "renamed");
  }

  // ------------------------------------------------------ SessionConfigPort impl

  /** SessionConfigPort: the SDK confirmed the transcript (system/init). */
  public markStarted(sessionId: string): void {
    this.sessionManager.markStarted(sessionId);
    this.publishListRow(sessionId, "new");
  }

  public getBoxViewport(
    sessionId: string,
    box: string
  ): { width: number; height: number; hidden?: boolean } | undefined {
    return this.canvas.getViewport(this.canonical(sessionId), box);
  }

  public getSession(
    sessionId: string
  ): ReturnType<SessionConfigPort["getSession"]> {
    const session = this.resolveSession(sessionId);
    return session
      ? {
          workspacePath: session.workspacePath,
          model: session.model,
          effort: session.effort,
          started: session.started,
          // The session theme goes into the main + box agents' system prompts.
          theme: session.theme,
        }
      : undefined;
  }

  /**
   * Header model/effort pick (like `/model` + `/effort`): stored on the
   * session, applied to its live query, and remembered in Claude Code's
   * `~/.claude/settings.json` for the next new session.
   */
  public async changeModel(
    sessionId: string,
    pick: { model?: string; effort?: EffortLevel }
  ): Promise<SessionInfo> {
    const canonical = this.canonical(sessionId);
    const session = this.sessionManager.setSessionModel(canonical, pick);
    await this.runner.applyModelChange(canonical);
    writeModelPrefs(pick);
    this.publishStatus(canonical, undefined, session.model ?? DEFAULT_MODEL_VALUE);
    return session;
  }

  // ------------------------------------------------------------- CanvasToolPort

  /** CanvasToolPort: the runner's MCP server dispatches through here. */
  public execute(
    sessionId: string,
    toolName: string,
    args: Record<string, unknown>,
    caller?: string
  ): Promise<string> {
    return this.executeCanvasTool(sessionId, toolName, args, caller);
  }

  /** Executes a canvas tool (run_js). `caller` = the calling agent's dir. */
  public async executeCanvasTool(
    sessionId: string,
    toolName: string,
    args: Record<string, unknown>,
    caller: string = MAIN_BOX
  ): Promise<string> {
    const canonical = this.canonical(sessionId);
    this.sessionManager.requireSession(canonical);
    return this.dispatcher.execute(canonical, toolName, args, caller);
  }

  // ------------------------------------------------------------------ run_js

  /**
   * run_js transport: one transient `canvas.run_js` event to the session's
   * page (never replayed), carrying the newest saved revision of the target
   * so the page first waits for that page generation to be ready. Its reply
   * comes back through deliverRunJsResult; 10s budget for all of it.
   */
  public runJs(sessionId: string, box: string, code: string): Promise<RunJsResult> {
    const canonical = this.canonical(sessionId);
    const session = this.sessionManager.requireSession(canonical);
    if (this.hub.subscriberCount(canonical) === 0) {
      return Promise.resolve({
        ok: false,
        logs: [],
        error: "The session's page is not open, so there is no page to run code in.",
      });
    }
    const revision =
      box === MAIN_BOX
        ? (this.mainSaveRevision.get(canonical) ?? 0)
        : (this.canvas.getBox(canonical, box)?.revision ?? 0);
    return this.runJsBroker.run(canonical, (requestId, timeoutMs) => {
      this.hub.publishTransient(
        canonical,
        this.factory.build(canonical, session.nativeSessionId, "canvas.run_js", {
          requestId,
          ...(box === MAIN_BOX ? {} : { box }),
          code,
          revision,
          timeoutMs,
        })
      );
    });
  }

  /** POST /api/canvas/run-js: the page's reply. False when late/unknown. */
  public deliverRunJsResult(sessionId: string, requestId: string, result: unknown): boolean {
    return this.runJsBroker.deliver(this.canonical(sessionId), requestId, result);
  }

  // --------------------------------------------------------------- live page

  /** True when `pageId` is the session's live page (routes reject the others). */
  public isLivePage(sessionId: string, pageId: unknown): boolean {
    return this.pages.isLive(this.canonical(sessionId), typeof pageId === "string" ? pageId : undefined);
  }

  /** For a page that may not connect: the last canvas, shown dimmed under "Move it here?". */
  public createPageElsewhereEnvelope(sessionId: string): ServerEvent {
    const canonical = this.canonical(sessionId);
    const session = this.sessionManager.requireSession(canonical);
    const tree = this.canvas.getLastGood(canonical) ?? this.readCanvasTree(session);
    return this.envelope(canonical, "page.elsewhere", { tree });
  }

  /** The final event of a stream whose page was replaced by another page. */
  public createTakenOverEnvelope(sessionId: string): ServerEvent {
    return this.envelope(this.canonical(sessionId), "page.taken_over", {});
  }

  private setPendingSubmit(canonical: string, agentDir: string, text: string): void {
    let byDir = this.pendingSubmits.get(canonical);
    if (!byDir) this.pendingSubmits.set(canonical, (byDir = new Map()));
    byDir.set(agentDir, text);
  }

  private clearPendingSubmit(canonical: string, agentDir: string): void {
    this.pendingSubmits.get(canonical)?.delete(agentDir);
  }

  private pendingSubmitOf(canonical: string, agentDir: string): string | undefined {
    return this.pendingSubmits.get(canonical)?.get(agentDir);
  }

  // -------------------------------------------------------------- canvas state

  /**
   * POST /api/canvas/state: a page called canvas.setState(patch) (directly
   * or through run_js). Merges the patch into `<box>/state.json` (a host
   * write: the watcher does not reload any page for it) and keeps the
   * stored last-good tree in step (box frames reload from it). Nothing is
   * sent back: the one page that called it already shows the new state.
   */
  public setCanvasState(
    sessionId: string,
    box: string,
    patch: Record<string, unknown>
  ): { ok: true; state: Record<string, unknown> } | { ok: false; error: string } {
    if (box !== MAIN_BOX && !isValidBoxName(box)) return { ok: false, error: `invalid box name "${box}"` };
    const canonical = this.canonical(sessionId);
    const session = this.sessionManager.requireSession(canonical);
    // "tasks" is host-owned (the agent's task list): a page never writes it.
    const { patch: pagePatch } = withoutHostKeys(patch);
    return this.mergeAgentState(canonical, session, box, pagePatch);
  }

  /** `<box>/state.json` of a session's agent ("main" or a box name). */
  private agentStateRoot(session: SessionInfo, box: string): string {
    return path.resolve(sessionCanvasRoot(session.workspacePath, session.sessionId), box);
  }

  /** Host write of a state patch + the stored last-good tree kept in step. */
  private mergeAgentState(
    canonical: string,
    session: SessionInfo,
    box: string,
    patch: Record<string, unknown>
  ): { ok: true; state: Record<string, unknown> } | { ok: false; error: string } {
    const agentRoot = this.agentStateRoot(session, box);
    const current = readCanvasStateFile(agentRoot);
    if (!current.ok) return { ok: false, error: current.error };
    const state = mergeStatePatch(current.state, patch);
    try {
      writeCanvasStateFile(agentRoot, state);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }

    const lastGood = this.canvas.getLastGood(canonical, box);
    if (lastGood) {
      const root = { ...lastGood.root };
      if (Object.keys(state).length > 0) root.state = state;
      else delete root.state;
      this.canvas.setLastGood(canonical, { ...lastGood, root }, box);
    }
    return { ok: true, state };
  }

  /** CanvasToolPort: the task list saved in `agentDir`'s state.json (seeds a query's tracker). */
  public agentTasks(sessionId: string, agentDir: string): TaskItem[] {
    if (agentDir !== MAIN_BOX && !isValidBoxName(agentDir)) return [];
    const session = this.sessionManager.findSession(this.canonical(sessionId));
    if (!session) return [];
    const current = readCanvasStateFile(this.agentStateRoot(session, agentDir));
    return current.ok ? parseTaskList(current.state[TASKS_KEY]) : [];
  }

  /**
   * CanvasToolPort: the agent of `agentDir` changed its task list
   * (TodoWrite / Task tools). Saved to its state.json "tasks" (notes of
   * removed tasks pruned) and sent to the live page as canvas.host_state,
   * which applies it like canvas.setState (no reload).
   */
  public setAgentTasks(sessionId: string, agentDir: string, tasks: TaskItem[]): void {
    if (agentDir !== MAIN_BOX && !isValidBoxName(agentDir)) return;
    const canonical = this.canonical(sessionId);
    const session = this.sessionManager.findSession(canonical);
    if (!session) return;
    const current = readCanvasStateFile(this.agentStateRoot(session, agentDir));
    if (!current.ok) {
      console.warn(`[engine] task list not saved (${agentDir}): ${current.error}`);
      return;
    }
    const patch = tasksStatePatch(current.state, tasks);
    const result = this.mergeAgentState(canonical, session, agentDir, patch);
    if (!result.ok) {
      console.warn(`[engine] task list not saved (${agentDir}): ${result.error}`);
      return;
    }
    this.broadcast(
      canonical,
      this.envelope(canonical, "canvas.host_state", {
        ...(agentDir === MAIN_BOX ? {} : { box: agentDir }),
        patch,
        state: result.state,
      })
    );
  }

  /** CanvasToolPort: new user input reached `agentDir`'s agent. */
  public markCanvasInput(sessionId: string, agentDir: string): void {
    this.turns.markInput(this.canonical(sessionId), agentDir);
  }

  /**
   * CanvasToolPort: read by the runner's Stop hook. A save the agent made
   * just before ending its turn may still sit in the watcher's debounce (or
   * its fs event may not have arrived): the watcher processes that dir
   * first, so the hook never blocks a turn that did render.
   */
  public async canvasTurnState(sessionId: string, agentDir: string): Promise<CanvasTurnState> {
    const canonical = this.canonical(sessionId);
    const session = this.sessionManager.findSession(canonical);
    if (session) {
      canvasWatcherManager
        .get(session.workspacePath)
        ?.flush(canvasSessionDir(canonical), agentDir, this.turns.inputAt(canonical, agentDir));
    }
    return this.turns.state(canonical, agentDir);
  }

  // ------------------------------------------------------------- SSE plumbing

  public subscribe(sessionId: string, listener: (event: ServerEvent) => void): () => void {
    return this.hub.subscribe(sessionId, listener);
  }

  /** Publish → transport replay buffer + fan-out to the session's subscribers. */
  public broadcast(sessionId: string, envelope: ServerEvent): void {
    this.hub.publish(sessionId, envelope);
  }

  private envelope<T extends ServerEventType>(
    sessionId: string,
    type: T,
    payload: ServerEventOf<T>["payload"]
  ): ServerEvent {
    const canonical = this.canonical(sessionId);
    const nativeSessionId =
      this.sessionManager.findSession(canonical)?.nativeSessionId ?? `native-${canonical}`;
    return this.factory.build(canonical, nativeSessionId, type, payload);
  }

  // ------------------------------------------------------- live canvas pipeline

  /**
   * Starts (or reuses) the recursive canvas watcher for the session's
   * workspace. One watcher per workspace path; saves fan out to every
   * session bound to that workspace (the hooks close over the workspace).
   */
  public ensureWatcher(sessionId: string): void {
    const canonical = this.canonical(sessionId);
    const session = this.sessionManager.requireSession(canonical);
    defaultCanvasWatcherManager.watch(session.workspacePath, session.workspacePath, {
      nextRevision: () => 1, // per-session revisions are assigned at emit time
      onTree: (sessionDir, agentDir, tree) =>
        this.onWatcherTree(session.workspacePath, sessionDir, agentDir, tree),
      onInvalid: (sessionDir, agentDir, error) =>
        this.onWatcherInvalid(session.workspacePath, sessionDir, agentDir, error),
      // Identical content saved again: nothing to re-render, but the agent
      // did render this turn (the Stop hook must not block it).
      onResaved: (sessionDir, agentDir) => {
        for (const owner of this.canvasOwners(session.workspacePath, sessionDir)) {
          this.turns.markSaved(owner.sessionId, agentDir);
        }
      },
    });
  }

  /**
   * Sessions that own `canvas/<sessionDir>/` in a workspace. Each session
   * has its own canvas namespace, so a save reaches exactly its owner.
   */
  private canvasOwners(workspacePath: string, sessionDir: string): SessionInfo[] {
    return this.sessionManager
      .listSessions()
      .filter(
        (s) => s.workspacePath === workspacePath && canvasSessionDir(s.sessionId) === sessionDir
      );
  }

  private onWatcherTree(
    workspacePath: string,
    sessionDir: string,
    agentDir: string,
    tree: ComponentTree
  ): void {
    for (const session of this.canvasOwners(workspacePath, sessionDir)) {
      this.turns.markSaved(session.sessionId, agentDir);
    }
    // Sub-agent box dirs (canvas/<session>/<box>/) never touch the main
    // canvas: they emit box.state when that box is bound live
    // (stale dirs from earlier runs stay inert).
    if (agentDir !== MAIN_AGENT_DIR) {
      this.onBoxTree(workspacePath, sessionDir, agentDir, tree);
      return;
    }
    for (const session of this.canvasOwners(workspacePath, sessionDir)) {
      const revision = this.canvas.nextRevision(session.sessionId);
      // A new revision = a full reload of the page's iframe (the node id
      // stays stable; the client keys the iframe by revision) — which also
      // ends a submit's pending lock.
      const withRevision: ComponentTree = { ...tree, revision };
      this.clearPendingSubmit(session.sessionId, MAIN_BOX);
      this.canvas.setLastGood(session.sessionId, withRevision);
      this.mainSaveRevision.set(session.sessionId, revision);
      this.broadcast(
        session.sessionId,
        this.factory.build(
          session.sessionId,
          session.nativeSessionId,
          "tree.snapshot",
          { tree: withRevision, reason: "save" },
          { treeRevision: revision }
        )
      );
    }
  }

  private onWatcherInvalid(
    workspacePath: string,
    sessionDir: string,
    agentDir: string,
    error: string
  ): void {
    for (const session of this.canvasOwners(workspacePath, sessionDir)) {
      this.turns.markRejected(session.sessionId, agentDir, error);
    }
    if (agentDir !== MAIN_AGENT_DIR) {
      for (const session of this.canvasOwners(workspacePath, sessionDir)) {
        const rec = this.canvas.getBox(session.sessionId, agentDir);
        if (rec?.kind !== "running") continue;
        this.broadcastBox(session, {
          box: agentDir,
          revision: rec.revision,
          invalidSave: `Canvas save rejected (${agentDir}): ${error}`,
        });
      }
      return;
    }
    for (const session of this.canvasOwners(workspacePath, sessionDir)) {
      const lastGood = this.canvas.getLastGood(session.sessionId) ?? this.welcomeTree(session);
      this.broadcast(
        session.sessionId,
        this.factory.build(
          session.sessionId,
          session.nativeSessionId,
          "tree.snapshot",
          {
            tree: lastGood,
            reason: "save",
            invalidSave: `Canvas save rejected (${agentDir}): ${error}`,
          },
          { treeRevision: lastGood.revision }
        )
      );
    }
  }

  // ------------------------------------------------------------ portal boxes

  private broadcastBox(session: SessionInfo, payload: BoxStatePayload): void {
    this.broadcast(
      session.sessionId,
      this.factory.build(session.sessionId, session.nativeSessionId, "box.state", payload, {
        agentId: payload.box,
      })
    );
  }

  private onBoxTree(workspacePath: string, sessionDir: string, box: string, tree: ComponentTree): void {
    if (!isValidBoxName(box)) return;
    for (const session of this.canvasOwners(workspacePath, sessionDir)) {
      if (!this.canvas.isBoxRunning(session.sessionId, box)) continue;
      this.storeBoxTree(session, box, tree);
    }
  }

  private storeBoxTree(session: SessionInfo, box: string, tree: ComponentTree): void {
    const revision = this.canvas.nextRevision(session.sessionId, box);
    this.canvas.setLastGood(session.sessionId, { ...tree, revision }, box);
    this.clearPendingSubmit(session.sessionId, box); // the box page reloads
    this.broadcastBox(session, { box, revision });
  }

  /**
   * Binds a box live in a session: the runner started its box agent's own
   * query. Idempotent. If the box dir already holds a valid entry it is
   * shown immediately.
   */
  public bindBox(sessionId: string, box: string): void {
    if (!isValidBoxName(box)) return;
    const canonical = this.canonical(sessionId);
    // SdkEventPort: an unknown (just deleted) session is dropped, never an error.
    const session = this.sessionManager.findSession(canonical);
    if (!session || !this.canvas.startBox(canonical, box)) return;
    this.ensureWatcher(canonical);
    const entry = buildCanvasEntryTree(session.workspacePath, session.sessionId, box, 1);
    if (entry.ok) {
      this.storeBoxTree(session, box, entry.tree);
    } else {
      this.broadcastBox(session, { box, revision: 0 });
    }
  }

  /**
   * A box agent ended → client restores fallback + ✖. Only the first end
   * of a running box is announced (⛔ / ■ end boxes at once; the aborted box
   * query's own report is then a no-op). An unknown session is dropped: a
   * deleted session's aborted box query ends AFTER its record is gone.
   */
  public endBox(sessionId: string, box: string, status: BoxEndStatus): void {
    const canonical = this.canonical(sessionId);
    const session = this.sessionManager.findSession(canonical);
    if (!session || !this.canvas.endBox(canonical, box, status)) return;
    this.clearPendingSubmit(canonical, box);
    const rec = this.canvas.getBox(canonical, box);
    this.broadcastBox(session, { box, revision: rec?.revision ?? 0, ended: status });
  }

  public listBoxes(sessionId: string): BoxStatePayload[] {
    const canonical = this.canonical(sessionId);
    return this.canvas.listBoxes(canonical).map((r) => {
      const pending = r.kind === "ended" ? undefined : this.pendingSubmitOf(canonical, r.name);
      return {
        box: r.name,
        revision: r.revision,
        ...(r.kind === "ended" ? { ended: r.status } : {}),
        ...(pending !== undefined ? { pending } : {}),
      };
    });
  }

  /**
   * A slide action (click / form submit) on the main canvas or in a box →
   * that agent's next user message, carrying the canvas/box size:
   *  - main: sendUserInput (new turn when idle, steer when busy)
   *  - box (decision #7, never a main-agent prompt): the box agent's own
   *    session — steer when its turn is running, else its next turn;
   *    "ended" when the box has no live agent.
   * `pendingText` = what the clicked button shows until the agent answers;
   * kept so a page opened mid-turn (move, reload) shows the same lock.
   */
  public submitSlideAction(
    sessionId: string,
    box: string,
    payload: SlideActionPayload,
    pendingText?: string
  ): { mode: "none" | "steered" | "turn" | "ended"; turn: Promise<void> } {
    const canonical = this.canonical(sessionId);
    this.sessionManager.requireSession(canonical);
    const isBox = box !== MAIN_BOX;
    const text = slideActionPrompt(payload, this.canvas.getViewport(canonical, box), { box: isBox });
    if (!isBox) {
      if (!text) return { mode: "none", turn: Promise.resolve() };
      const sent = this.sendUserInput(canonical, text);
      if (sent.mode !== "none" && pendingText !== undefined) this.setPendingSubmit(canonical, box, pendingText);
      return sent;
    }
    const rec = this.canvas.getBox(canonical, box);
    if (!rec || rec.kind === "ended") return { mode: "ended", turn: Promise.resolve() };
    if (!text) return { mode: "none", turn: Promise.resolve() };
    const mode = this.runner.sendToBox(canonical, box, text);
    // Only a delivered action keeps the lock: with no box agent (e.g. after
    // a server restart) nothing would ever clear it (storeBoxTree / endBox).
    if (pendingText !== undefined && mode !== "ended") this.setPendingSubmit(canonical, box, pendingText);
    return { mode, turn: Promise.resolve() };
  }

  /**
   * A typed message from the Activity panel's per-agent composer, sent as
   * plain text (no slide-action wrapper):
   *  - main: sendUserInput (new turn when idle, steer when busy)
   *  - box: that box agent's own session (steer / next turn); "ended" when
   *    the box has no live agent.
   */
  public sendAgentMessage(
    sessionId: string,
    box: string,
    text: string
  ): { mode: "none" | "steered" | "turn" | "ended"; turn: Promise<void> } {
    const canonical = this.canonical(sessionId);
    this.sessionManager.requireSession(canonical);
    if (box === MAIN_BOX) return this.sendUserInput(canonical, text);
    const rec = this.canvas.getBox(canonical, box);
    if (!rec || rec.kind === "ended") return { mode: "ended", turn: Promise.resolve() };
    const trimmed = String(text ?? "").trim();
    if (!trimmed) return { mode: "none", turn: Promise.resolve() };
    return { mode: this.runner.sendToBox(canonical, box, trimmed), turn: Promise.resolve() };
  }

  /**
   * Full iframe document for a box (GET /api/canvas/frame/<sid>/<box>):
   * the last good tree of the box, else its entry file on disk.
   */
  public buildBoxDocument(sessionId: string, box: string, serverOrigin: string): string | undefined {
    if (!isValidBoxName(box)) return undefined;
    const session = this.resolveSession(sessionId);
    if (!session) return undefined;
    const tree =
      this.canvas.getLastGood(session.sessionId, box) ??
      ((): ComponentTree | undefined => {
        const entry = buildCanvasEntryTree(session.workspacePath, session.sessionId, box, 1);
        return entry.ok ? entry.tree : undefined;
      })();
    if (!tree) return undefined;
    const root = tree.root;
    return buildIframeDocument({
      ...(root.kind === "tsx"
        ? { mode: "tsx" as const, compiled: root.compiled, chunks: root.chunks }
        : { mode: "html" as const, html: root.html, css: root.css, js: root.js }),
      kitCss: root.kitCss,
      state: root.state,
      sessionId: session.sessionId,
      serverOrigin,
      agentDir: box,
      box,
    });
  }

  private welcomeTree(session: SessionInfo): ComponentTree {
    return buildWelcomeTree(
      session.nativeSessionId,
      session.model ?? DEFAULT_MODEL_VALUE
    );
  }

  /**
   * Canvas state at bootstrap/refresh: READ THE AGENT'S ENTRY FILE FROM
   * DISK (main.html | main.tsx — extension decides the kind). A missing
   * or unreadable entry renders the welcome slide instead.
   */
  public readCanvasTree(session: SessionInfo): ComponentTree {
    const prev = this.canvas.getLastGood(session.sessionId);
    const revision = this.canvas.nextRevision(session.sessionId);
    const result = buildCanvasEntryTree(session.workspacePath, session.sessionId, MAIN_AGENT_DIR, revision);
    if (result.ok) {
      // Nothing changed on disk (slide, assets and state.json — last-good
      // follows host state writes): keep its revision, so a live page's
      // re-bootstrap (an SSE reconnect mid-turn rebuilds history)
      // does not remount the iframe.
      if (prev && isDeepStrictEqual({ ...prev, revision }, result.tree)) return prev;
      this.canvas.setLastGood(session.sessionId, result.tree);
      return result.tree;
    }
    return this.welcomeTree(session);
  }

  // ---------------------------------------------------------------- bootstrap

  public createBootstrapEnvelope(
    sessionId: string
  ): Envelope<"session.bootstrap", SessionBootstrapPayload> {
    const canonical = this.canonical(sessionId);
    const session = this.sessionManager.requireSession(canonical);
    this.ensureWatcher(canonical);

    const tree = this.readCanvasTree(session);
    const permissionMode = this.displayedPermissionMode(canonical);

    const payload: SessionBootstrapPayload = {
      nativeSessionId: session.nativeSessionId,
      workspacePath: session.workspacePath,
      model: session.model,
      effort: session.effort,
      permissionMode,
      tree,
      recentActivity: this.activityLog.list(canonical),
      status: {
        nativeStatus: session.status,
        model: session.model,
        permissionMode,
        ...this.startedAtField(canonical, session.status),
      },
      boxes: this.listBoxes(canonical),
      // Open approval cards and a waiting submit come from the server, so a
      // page that opens mid-turn (move, reload) shows and answers them.
      approvals: this.broker.listPending(canonical),
      ...(this.pendingSubmitOf(canonical, MAIN_BOX) !== undefined
        ? { pendingSubmit: this.pendingSubmitOf(canonical, MAIN_BOX) }
        : {}),
      backgroundTasks: this.runner.backgroundTasks(canonical),
    };

    const envelope = this.factory.build(
      canonical,
      session.nativeSessionId,
      "session.bootstrap",
      payload,
      { treeRevision: tree.revision }
    );

    // Buffered for Last-Event-ID reconnects; NOT broadcast (SSE route
    // delivers it as an initial event itself).
    getSessionReplayBuffer(canonical).append(envelope);
    return envelope;
  }

  // ------------------------------------------- transcript activity rebuild

  /**
   * Canvas state no longer walks the transcript (the entry file on disk is
   * the truth); what replay reconstructs is the ACTIVITY history only.
   */
  public async rebuildCanvasFromTranscript(
    sessionId: string
  ): Promise<{ activities: ActivityPayload[]; sawTranscript: boolean }> {
    const canonical = this.canonical(sessionId);
    const session = this.sessionManager.requireSession(canonical);

    const transcript = await this.runner.fetchTranscript(canonical, session.workspacePath);
    const { activities, sawTranscript } = reconstructActivities((transcript.messages ?? []) as TranscriptMessage[], {
      queue: transcript.queue,
      live: this.runner.hasLiveQuery(canonical),
      waitingSteers: this.runner.waitingSteers(canonical),
    });

    if (activities.length > 0) {
      this.activityLog.replaceAll(canonical, keepBoxActivities(activities, this.activityLog.list(canonical)));
    }
    return { activities, sawTranscript };
  }

  /**
   * Opening a session rebuilds its activity history from the transcript
   * only when needed: the log is stamped with the transcript's mtime when it
   * is rebuilt, and again when this app's own turn ends (the live
   * activity.append events kept it current). Same mtime on the next open →
   * the in-memory log is already right, no transcript read. A server
   * restart (no stamp) or a change from outside (the CLI) → rebuild.
   */
  private readonly historyStamps = new Map<string, number>();

  /**
   * True when the activity log already matches the transcript on disk.
   * While this app's own main query is live (mid-turn the transcript is
   * always newer than the stamp), the live log is the truth: it also holds
   * what no transcript has (box-agent cards, host cards such as "Execution
   * Interrupted"), which a rebuild would wipe.
   */
  public async activityHistoryIsCurrent(sessionId: string): Promise<boolean> {
    const canonical = this.canonical(sessionId);
    const stamp = this.historyStamps.get(canonical);
    if (stamp === undefined) return false;
    if (this.runner.hasLiveQuery(canonical)) return true;
    return (await statTranscript(canonical))?.mtimeMs === stamp;
  }

  /** Rebuilds the activity history from the transcript and stamps it. */
  public async loadActivityHistory(sessionId: string): Promise<void> {
    const canonical = this.canonical(sessionId);
    // mtime BEFORE reading: a write during the rebuild leaves the stamp older → rebuilt next time.
    const before = await statTranscript(canonical);
    await this.rebuildCanvasFromTranscript(canonical);
    if (before) this.historyStamps.set(canonical, before.mtimeMs);
  }

  /** This app's own turn ended: the live log is current up to the transcript as it is now. */
  private stampActivityHistory(canonical: string): void {
    void statTranscript(canonical).then((found) => {
      if (found) this.historyStamps.set(canonical, found.mtimeMs);
    });
  }

  // -------------------------------------------------------------- turn flow

  /** Dispatches a user message through the SDK runner (serialized per session). */
  public async submitUserInput(sessionId: string, text: string): Promise<void> {
    await this.sendUserInput(sessionId, text).turn;
  }

  /**
   * Synchronous dispatch of the user's input to the MAIN agent, so routes
   * can answer how it was delivered:
   *  - "steered":  pushed into the running turn (D5) — no new turn
   *  - "turn":     idle → a new serialised turn (`turn` settles with it)
   * Throws (unknown session, SteerError) instead of falling back to a queue.
   */
  public sendUserInput(
    sessionId: string,
    text: string
  ): { mode: "none" | "steered" | "turn"; turn: Promise<void> } {
    const trimmed = String(text ?? "").trim();
    if (!trimmed) return { mode: "none", turn: Promise.resolve() };
    const canonical = this.canonical(sessionId);
    this.sessionManager.requireSession(canonical); // unknown id → NotFoundError

    const sent = this.runner.send(canonical, trimmed);
    return sent.steered
      ? { mode: "steered", turn: Promise.resolve() }
      : { mode: "turn", turn: sent.turn };
  }

  /**
   * ■ Interrupt (decision #14): stops the MAIN agent's current turn only —
   * box agents and the main query's background tasks keep running.
   */
  public interruptSession(sessionId: string): SessionInfo {
    const canonical = this.canonical(sessionId);
    const session = this.sessionManager.requireSession(canonical);

    this.runner.interrupt(canonical);
    // The runner's pump reports `interrupted` again when its aborted query
    // unwinds — a duplicate, dropped by the machine.
    this.setStatus(canonical, "interrupted", "Execution interrupted by user", session.model);
    this.emitActivity(canonical, {
      activityId: `act_int_${Date.now()}`,
      timestamp: new Date().toISOString(),
      kind: "session",
      title: "Execution Interrupted",
      description: "Session execution was interrupted by user.",
      status: "completed",
    });

    return session;
  }

  /**
   * ■ Stop one sub-agent (Activity panel box tab): aborts only its query
   * (also ends a long-lived idle box agent) and marks the box ended. The
   * main agent and every other box keep running; no completion wakeup.
   */
  public interruptBox(sessionId: string, box: string): SessionInfo {
    const canonical = this.canonical(sessionId);
    const session = this.sessionManager.requireSession(canonical);
    const live = this.canvas.listBoxes(canonical).find((b) => b.name === box && b.kind === "running");
    const running = this.runner.runningBoxes(canonical).includes(box);
    if (!live && !running) throw new NotFoundError(`No running sub-agent "${box}" in this session`);

    // The run's own finally emits endBox("stopped"); a live box without a
    // run (e.g. after a server restart) is ended here.
    if (!this.runner.stopBox(canonical, box)) this.endBox(canonical, box, "stopped");

    this.emitActivity(canonical, {
      activityId: `act_int_box_${Date.now()}`,
      timestamp: new Date().toISOString(),
      kind: "session",
      title: `Sub-agent "${box}" stopped`,
      description: `The sub-agent "${box}" was stopped by the user.`,
      status: "completed",
      box,
    });
    return session;
  }

  /**
   * Terminal boxes: a background shell's info + output path. Known shells
   * come from the runner; after a server restart only the file is left,
   * found on disk (status "ended": its end status is not known any more).
   */
  public shellInfo(
    sessionId: string,
    taskId: string
  ): { description: string; status: ShellStatus | "ended"; exitCode?: number; outputFile?: string } | undefined {
    const canonical = this.canonical(sessionId);
    const info = this.runner.shellInfo(canonical, taskId);
    const outputFile = info?.outputFile ?? findShellOutputFile(canonical, taskId);
    if (!info && !outputFile) return undefined;
    return {
      description: info?.description ?? "",
      status: info?.status ?? "ended",
      ...(info?.exitCode !== undefined ? { exitCode: info.exitCode } : {}),
      outputFile,
    };
  }

  /**
   * ■ on one background task (Activity panel's Background strip): stops
   * only that task (query.stopTask). The turn, the other tasks and the
   * sub-agents keep running. Unknown / already ended task → NotFoundError.
   */
  public async stopBackgroundTask(sessionId: string, taskId: string): Promise<SessionInfo> {
    const canonical = this.canonical(sessionId);
    const session = this.sessionManager.requireSession(canonical);
    const task = this.runner.backgroundTasks(canonical).find((t) => t.taskId === taskId);
    if (!task || !(await this.runner.stopBackgroundTask(canonical, taskId))) {
      throw new NotFoundError(`No running background task "${taskId}" in this session`);
    }
    this.emitActivity(canonical, {
      activityId: `act_stop_task_${Date.now()}`,
      timestamp: new Date().toISOString(),
      kind: "session",
      title: `Background task stopped: ${task.description || task.taskId}`,
      description: `The background task "${task.description || task.taskId}" was stopped by the user.`,
      status: "completed",
      rawEvent: { type: "background_task_stopped", taskId, taskType: task.taskType },
    });
    return session;
  }

  /**
   * ⛔ Stop all: every background task of the main query is stopped
   * (stop_task), then the session's SDK query is force-closed — main agent
   * + every sub-agent — and every live box is marked ended. The session
   * stays resumable: the next message opens a fresh query with `resume`.
   */
  public async interruptAll(sessionId: string): Promise<SessionInfo> {
    const canonical = this.canonical(sessionId);
    const session = this.sessionManager.requireSession(canonical);

    await this.runner.stopAll(canonical);
    for (const box of this.canvas.listBoxes(canonical)) {
      if (box.kind === "running") this.endBox(canonical, box.name, "stopped");
    }

    this.setStatus(canonical, "interrupted", "Session force-closed (all agents stopped)", session.model);
    this.emitActivity(canonical, {
      activityId: `act_int_all_${Date.now()}`,
      timestamp: new Date().toISOString(),
      kind: "session",
      title: "All Agents Stopped",
      description:
        "Main agent, every sub-agent and every background task were stopped by the user. Send a message to resume.",
      status: "completed",
    });
    return session;
  }

  /**
   * Deletes a session: closes its queries (main + every box agent), drops
   * the sidecar, then deletes the SDK transcript.
   */
  public async deleteSession(sessionId: string): Promise<void> {
    const canonical = this.canonical(sessionId);
    this.runJsBroker.cancelSession(canonical, "session deleted");
    this.mainSaveRevision.delete(canonical);
    this.historyStamps.delete(canonical);
    this.pendingSubmits.delete(canonical);
    this.pages.forget(canonical);
    this.runner.close(canonical);
    this.runner.forget(canonical);
    this.turns.clearSession(canonical);
    this.activityLog.clear(canonical);
    this.workingPeriods.forget(canonical);
    this.canvas.forgetSession(canonical);
    this.permissionStore.clearSessionOverride(canonical);
    try {
      forgetActivityPanelSession(canonical);
    } catch {
      // prefs file not writable — a stale entry is inert
    }
    const session = this.resolveSession(canonical);
    if (session) {
      this.sessionManager.dropSidecar(session.sessionId);
      if (this.sessionIndex.remove(session.sessionId) && this.sessionList.size > 0) {
        this.sessionList.publish({ kind: "remove", sessionId: session.sessionId });
      }
      // The session's canvas namespace (main + every box dir) and the files
      // the user sent it go with it.
      for (const dir of [
        sessionCanvasRoot(session.workspacePath, session.sessionId),
        sessionUploadsDir(session.workspacePath, session.sessionId),
      ]) {
        try {
          fs.rmSync(dir, { recursive: true, force: true });
        } catch {
          // locked/read-only workspace — a stale dir is inert
        }
      }
    }
    await this.runner.deleteSessionById(canonical, session?.workspacePath ?? launchDir());
  }

  // --------------------------------------------------------------- viewport

  public setCanvasViewport(
    sessionId: string,
    size: { width: number; height: number; hidden?: boolean },
    box: string = MAIN_BOX
  ): void {
    this.canvas.setViewport(this.canonical(sessionId), size, box);
  }

  public getCanvasViewport(
    sessionId: string,
    box: string = MAIN_BOX
  ): { width: number; height: number; hidden?: boolean } | undefined {
    return this.canvas.getViewport(this.canonical(sessionId), box);
  }

  // ------------------------------------------------------------- permissions

  public resolveDecision(decision: PermissionDecisionInput): boolean {
    return this.broker.resolveDecision(decision);
  }

  public resolveEffectivePermissions(sessionId: string): EffectivePermissions {
    return this.permissionStore.resolveEffective(this.canonical(sessionId));
  }
}

const globalForEngine = globalThis as unknown as {
  __webAgentEngine?: Engine;
};

export const defaultEngine =
  globalForEngine.__webAgentEngine ??
  new Engine(defaultSessionManager, getDefaultPermissionStore());
Object.setPrototypeOf(defaultEngine, Engine.prototype);
if (process.env.NODE_ENV !== "production") {
  globalForEngine.__webAgentEngine = defaultEngine;
}
