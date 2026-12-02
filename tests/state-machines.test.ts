/**
 * Tests: explicit state machines —
 *  - the shared main-agent status machine (protocol/session-status) and its
 *    single writer Engine.setStatus (dedupe, illegal transitions refused);
 *  - the PermissionBroker's one settle path, listPending with real input,
 *    approvals in the bootstrap and the client reducer REPLACING them.
 */

import fs from "fs";
import os from "os";
import path from "path";
import { describe, it, expect, vi, afterEach } from "vitest";
import {
  NATIVE_SESSION_STATUSES,
  applyStatus,
  canTransition,
  classifyStatus,
  isWorking,
  type NativeSessionStatus,
  type PermissionRequestPayload,
  type ServerEvent,
  type SessionBootstrapPayload,
} from "@/protocol";
import { PermissionBroker, type PermissionResult } from "@/agent/permission-broker";
import { createTestPermissionStore, type EffectivePermissions } from "@/agent/permission-store";
import { Engine } from "@/agent/engine";
import { SessionStore } from "@/agent/session-store";
import { defaultCanvasWatcherManager } from "@/agent/canvas-watcher";
import { sidebarStatus } from "@/agent/session-list";
import { headerStatus, floatingPill } from "@/app/session/[id]/state/agent-status";
import { initialSessionState, sessionReducer } from "@/app/session/[id]/state/session-reducer";
import { BoxRun, BOX_ENDED_MID_TURN } from "@/agent/sdk-runner";
import { SessionIndex } from "@/agent/session-index";
import { EMPTY_CONTEXT_VIEW, contextViewReducer } from "@/app/session/[id]/components/context-drawer";

const tempDir = (prefix: string) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

// ------------------------------------------------------------ status machine

describe("session-status machine (pure)", () => {
  it("isWorking is the one shared rule: only running", () => {
    for (const s of NATIVE_SESSION_STATUSES) expect(isWorking(s)).toBe(s === "running");
    expect(isWorking(undefined)).toBe(false);
    expect(isWorking("thinking")).toBe(false); // client-only drift is gone
  });

  it("server sidebar, client header and floating pill all agree with classifyStatus", () => {
    for (const s of [...NATIVE_SESSION_STATUSES, undefined]) {
      const cls = classifyStatus(s);
      expect(headerStatus(s).tone).toBe(cls);
      expect(sidebarStatus(s)).toBe(cls === "working" ? cls : "idle");
      expect(floatingPill({ status: s, pendingApprovals: 0, activities: [] }) !== null).toBe(cls === "working");
    }
  });

  it("identical consecutive statuses are duplicates, not transitions", () => {
    for (const s of NATIVE_SESSION_STATUSES) expect(applyStatus(s, s)).toEqual({ kind: "duplicate" });
  });

  it("allows the real flows", () => {
    const flows: NativeSessionStatus[][] = [
      ["ready", "running", "completed", "ready"],
      ["ready", "running", "completed", "background_work", "running", "completed", "ready"],
      ["ready", "running", "interrupted", "running", "failed", "ready"],
      ["interrupted", "ready"],
    ];
    for (const flow of flows) {
      for (let i = 1; i < flow.length; i++) {
        expect(canTransition(flow[i - 1], flow[i]), `${flow[i - 1]} → ${flow[i]}`).toBe(true);
      }
    }
  });

  it("interrupt and failure are reachable from every other status", () => {
    for (const s of NATIVE_SESSION_STATUSES) {
      if (s !== "interrupted") expect(canTransition(s, "interrupted")).toBe(true);
      if (s !== "failed") expect(canTransition(s, "failed")).toBe(true);
    }
  });

  it("refuses stale/impossible transitions", () => {
    for (const [a, b] of [
      ["interrupted", "completed"],
      ["interrupted", "background_work"],
      ["ready", "completed"],
      ["ready", "background_work"],
    ] as Array<[NativeSessionStatus, NativeSessionStatus]>) {
      const d = applyStatus(a, b);
      expect(d.kind).toBe("rejected");
    }
  });
});

describe("Engine.setStatus (single writer)", () => {
  let workspace: string | undefined;
  afterEach(() => {
    if (workspace) defaultCanvasWatcherManager.stop(workspace);
    vi.restoreAllMocks();
  });

  function setup() {
    workspace = tempDir("wa-sm-ws-");
    const store = new SessionStore();
    const engine = new Engine(store, createTestPermissionStore(path.join(tempDir("wa-sm-p-"), "p.json")));
    store.registerSession("sess-sm", { workspacePath: workspace });
    const envelopes: ServerEvent[] = [];
    engine.subscribe("sess-sm", (e) => envelopes.push(e));
    const statuses = () =>
      envelopes.filter((e) => e.type === "session.status").map((e) => (e.payload as { nativeStatus: string }).nativeStatus);
    return { engine, store, statuses };
  }

  it("broadcasts once per transition: a repeated interrupted is dropped", () => {
    const h = setup();
    h.engine.setStatus("sess-sm", "running");
    expect(h.engine.setStatus("sess-sm", "interrupted")).toEqual({ kind: "apply" });
    expect(h.engine.setStatus("sess-sm", "interrupted")).toEqual({ kind: "duplicate" });
    expect(h.statuses()).toEqual(["running", "interrupted"]);
  });

  it("interruptSession emits exactly one interrupted (runner + engine report it)", () => {
    const h = setup();
    h.engine.setStatus("sess-sm", "running");
    h.engine.interruptSession("sess-sm");
    expect(h.statuses().filter((s) => s === "interrupted")).toHaveLength(1);
  });

  it("an illegal transition is reported as an error and not applied", () => {
    const h = setup();
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    h.engine.setStatus("sess-sm", "running");
    h.engine.setStatus("sess-sm", "interrupted");
    const d = h.engine.setStatus("sess-sm", "completed"); // stale result after ⏸
    expect(d.kind).toBe("rejected");
    expect(err).toHaveBeenCalledTimes(1);
    expect(h.store.getSession("sess-sm")?.status).toBe("interrupted");
    expect(h.statuses()).toEqual(["running", "interrupted"]);
  });

  it("interrupted persists to the sidecar; leaving it persists too", () => {
    const h = setup();
    const s = h.store.createSession({ workspacePath: workspace! });
    const reload = () => {
      const fresh = new SessionStore();
      return fresh.findSession(s.sessionId)?.status;
    };
    expect(reload()).toBe("ready");
    h.engine.setStatus(s.sessionId, "interrupted");
    expect(reload()).toBe("interrupted");
    h.engine.setStatus(s.sessionId, "running");
    expect(reload()).toBe("ready");
  });
});

// ------------------------------------------------------------ approvals

const ASK: EffectivePermissions = { mode: "default", rules: {} } as unknown as EffectivePermissions;

function brokerHarness() {
  const store = createTestPermissionStore(path.join(tempDir("wa-sm-b-"), "p.json"));
  const requests: PermissionRequestPayload[] = [];
  const resolved: Array<{ sessionId: string; requestId: string; decision: string; reason?: string }> = [];
  const broker = new PermissionBroker({
    store,
    emitRequest: (_sid, p) => requests.push(p),
    emitResolved: (sessionId, p) => resolved.push({ sessionId, ...p }),
  });
  const ask = (sessionId: string, input: Record<string, unknown>, opts: { signal?: AbortSignal; box?: string } = {}) =>
    broker.createCanUseTool(sessionId, ASK, opts.box)("Bash", input, { signal: opts.signal });
  return { broker, requests, resolved, ask, store };
}

describe("PermissionBroker settle paths", () => {
  it("listPending returns the REAL input (and box)", () => {
    const h = brokerHarness();
    void h.ask("s1", { command: "rm -rf build" });
    void h.ask("s1", { command: "ls" }, { box: "research" });
    void h.ask("s2", { command: "pwd" });
    const list = h.broker.listPending("s1");
    expect(list.map((p) => p.input)).toEqual([{ command: "rm -rf build" }, { command: "ls" }]);
    expect(list[1].box).toBe("research");
    expect(list[0]).toEqual(h.requests[0]);
  });

  it("decision: one resolved event, promise answered, listener detached, second decision is stale", async () => {
    const h = brokerHarness();
    const ac = new AbortController();
    const remove = vi.spyOn(ac.signal, "removeEventListener");
    const p = h.ask("s1", { command: "ls" }, { signal: ac.signal });
    const { requestId } = h.requests[0];
    expect(h.broker.resolveDecision({ requestId, decision: "allow_once" })).toBe(true);
    expect(await p).toEqual({ behavior: "allow" });
    expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
    expect(h.broker.resolveDecision({ requestId, decision: "deny" })).toBe(false);
    ac.abort(); // detached: no second resolved event
    expect(h.resolved).toEqual([{ sessionId: "s1", requestId, decision: "allow_once" }]);
    expect(h.broker.hasPending("s1")).toBe(false);
  });

  it("deny carries the reason to the SDK and the clients", async () => {
    const h = brokerHarness();
    const p = h.ask("s1", { command: "ls" });
    const { requestId } = h.requests[0];
    h.broker.resolveDecision({ requestId, decision: "deny", reason: "not now" });
    expect(await p).toEqual({ behavior: "deny", message: "not now" });
    expect(h.resolved).toEqual([{ sessionId: "s1", requestId, decision: "deny", reason: "not now" }]);
  });

  it("abort signal: settles as interrupted exactly once", async () => {
    const h = brokerHarness();
    const ac = new AbortController();
    const p = h.ask("s1", { command: "ls" }, { signal: ac.signal });
    ac.abort();
    const r: PermissionResult = await p;
    expect(r).toEqual({ behavior: "deny", message: "Interrupted by user", interrupt: true });
    expect(h.resolved).toEqual([{ sessionId: "s1", requestId: h.requests[0].requestId, decision: "deny", reason: "interrupted" }]);
    expect(h.broker.resolveDecision({ requestId: h.requests[0].requestId, decision: "allow_once" })).toBe(false);
  });

  it("an already-aborted signal never shows a card", async () => {
    const h = brokerHarness();
    const ac = new AbortController();
    ac.abort();
    expect(await h.ask("s1", {}, { signal: ac.signal })).toMatchObject({ behavior: "deny", interrupt: true });
    expect(h.requests).toEqual([]);
    expect(h.resolved).toEqual([]);
  });

  it("rejectAllForSession: main scope keeps box cards; listeners detached; other sessions untouched", async () => {
    const h = brokerHarness();
    const ac = new AbortController();
    const main = h.ask("s1", { a: 1 }, { signal: ac.signal });
    void h.ask("s1", { b: 2 }, { box: "research" });
    void h.ask("s2", { c: 3 });
    expect(h.broker.rejectAllForSession("s1", "interrupted", "main")).toBe(1);
    expect(await main).toMatchObject({ behavior: "deny", interrupt: true });
    ac.abort(); // already settled → nothing more
    expect(h.resolved).toHaveLength(1);
    expect(h.broker.listPending().map((p) => p.input)).toEqual([{ b: 2 }, { c: 3 }]);
    expect(h.broker.rejectAllForSession("s1")).toBe(1);
    expect(h.broker.listPending().map((p) => p.input)).toEqual([{ c: 3 }]);
  });
});

describe("approvals in the bootstrap", () => {
  let workspace: string | undefined;
  afterEach(() => {
    if (workspace) defaultCanvasWatcherManager.stop(workspace);
  });

  it("a reload gets the open cards (with input) back", () => {
    workspace = tempDir("wa-sm-boot-");
    const store = new SessionStore();
    const engine = new Engine(store, createTestPermissionStore(path.join(tempDir("wa-sm-p-"), "p.json")));
    store.registerSession("sess-boot", { workspacePath: workspace });
    store.registerSession("sess-other", { workspacePath: workspace });
    void engine.broker.createCanUseTool("sess-boot", ASK)("Bash", { command: "make" });
    void engine.broker.createCanUseTool("sess-other", ASK)("Bash", { command: "nope" });

    const approvals = engine.createBootstrapEnvelope("sess-boot").payload.approvals;
    expect(approvals).toHaveLength(1);
    expect(approvals[0]).toMatchObject({ sessionId: "sess-boot", toolName: "Bash", input: { command: "make" } });

    engine.broker.rejectAllForSession("sess-boot");
    expect(engine.createBootstrapEnvelope("sess-boot").payload.approvals).toEqual([]);
  });
});

describe("sessionReducer: bootstrap REPLACES approvals", () => {
  const card = (requestId: string): PermissionRequestPayload => ({
    requestId,
    sessionId: "s",
    toolName: "Bash",
    input: { command: requestId },
  });
  const boot = (eventId: string, approvals: PermissionRequestPayload[]) => ({
    type: "bootstrap" as const,
    eventId,
    payload: {
      nativeSessionId: "s",
      workspacePath: "/w",
      tree: { root: { kind: "html", id: "r" } },
      recentActivity: [],
      status: { nativeStatus: "ready" },
      approvals,
    } as unknown as SessionBootstrapPayload,
  });

  it("a fresh page shows the server's open cards", () => {
    const st = sessionReducer(initialSessionState("s"), boot("b1", [card("p1")]));
    expect(st.approvals).toEqual([card("p1")]);
  });

  it("a resync drops cards resolved while away and adds new ones", () => {
    let st = initialSessionState("s");
    st = sessionReducer(st, { type: "permission_request", eventId: "e1", payload: card("old") });
    st = sessionReducer(st, { type: "permission_request", eventId: "e2", payload: card("kept") });
    st = sessionReducer(st, boot("b2", [card("kept"), card("new")]));
    expect(st.approvals.map((a) => a.requestId)).toEqual(["kept", "new"]);
  });
});


// ------------------------------------------------ implicit → explicit state

describe("BoxRun: how a box query ended (end status + wakeup)", () => {
  it("a query that ends before its first turn's result reports it as failed", () => {
    const run = new BoxRun("b");
    expect(run.end({ kind: "streamEnd" })).toEqual({ status: "failed", wakeup: BOX_ENDED_MID_TURN });
  });

  it("between turns the box ends with its LAST turn's outcome, nothing new to report", () => {
    const run = new BoxRun("b");
    expect(run.finishTurn("failed")).toBe(true);
    run.beginTurn();
    expect(run.finishTurn("completed")).toBe(true);
    expect(run.end({ kind: "streamEnd" })).toEqual({ status: "completed" });
  });

  it("stopped by the user: no report, ever", () => {
    const run = new BoxRun("b");
    run.stopByUser();
    expect(run.finishTurn("completed")).toBe(false);
    expect(run.end({ kind: "threw", message: "boom" })).toEqual({ status: "stopped" });
    expect(run.input.isEnded).toBe(true);
  });

  it("a thrown query is reported with its error", () => {
    const run = new BoxRun("b");
    run.finishTurn("completed");
    expect(run.end({ kind: "threw", message: "boom" })).toEqual({ status: "failed", wakeup: "boom" });
  });
});

describe("context drawer view (one state, newest load wins)", () => {
  const usage = (n: number) => ({ totalTokens: n }) as never;

  it("a slow older load never overwrites a newer reading", () => {
    let v = contextViewReducer(EMPTY_CONTEXT_VIEW, { type: "load", seq: 1, exact: true });
    v = contextViewReducer(v, { type: "load", seq: 2, exact: false });
    v = contextViewReducer(v, { type: "loaded", seq: 2, exact: false, result: { usage: usage(2) } });
    v = contextViewReducer(v, { type: "loaded", seq: 1, exact: true, result: { usage: usage(1) } });
    expect(v.shown).toEqual({ usage: usage(2), exact: false });
    expect(v.loading).toBeNull();
  });

  it("a new session starts empty and ignores the old session's answer", () => {
    let v = contextViewReducer(EMPTY_CONTEXT_VIEW, { type: "load", seq: 1, exact: false });
    v = contextViewReducer(v, { type: "loaded", seq: 1, exact: false, result: { usage: usage(1) } });
    v = contextViewReducer(v, { type: "load", seq: 2, exact: false });
    v = contextViewReducer(v, { type: "reset", seq: 3 });
    v = contextViewReducer(v, { type: "loaded", seq: 2, exact: false, result: { usage: usage(9) } });
    expect(v).toEqual({ ...EMPTY_CONTEXT_VIEW, seq: 3 });
  });

  it("an error keeps the last reading", () => {
    let v = contextViewReducer(EMPTY_CONTEXT_VIEW, { type: "load", seq: 1, exact: false });
    v = contextViewReducer(v, { type: "loaded", seq: 1, exact: false, result: { usage: usage(1) } });
    v = contextViewReducer(v, { type: "load", seq: 2, exact: true });
    v = contextViewReducer(v, { type: "loaded", seq: 2, exact: true, result: { error: "nope" } });
    expect(v.shown).toEqual({ usage: usage(1), exact: false });
    expect(v.error).toBe("nope");
  });
});

describe("canvas watcher lifecycle", () => {
  const hooks = { nextRevision: () => 1, onTree: () => {}, onInvalid: () => {} };

  it("an fs watcher error leaves it not running, and the manager replaces it", () => {
    const ws = tempDir("wa-watch-");
    const first = defaultCanvasWatcherManager.watch(ws, ws, hooks);
    expect(first.isRunning()).toBe(true);
    (first as unknown as { phase: { fsWatcher: import("fs").FSWatcher } }).phase.fsWatcher.emit("error", new Error("gone"));
    expect(first.isRunning()).toBe(false);
    const second = defaultCanvasWatcherManager.watch(ws, ws, hooks);
    expect(second).not.toBe(first);
    expect(second.isRunning()).toBe(true);
    defaultCanvasWatcherManager.stop(ws);
    expect(second.isRunning()).toBe(false);
  });
});

describe("session index build phase", () => {
  it("a failed build goes back to unbuilt and the next ready() retries", async () => {
    let fail = true;
    const index = new SessionIndex({
      listSessions: vi.fn(async () => {
        if (fail) throw new Error("listing failed");
        return [];
      }),
      sessionInfo: async () => undefined,
      findRecord: () => undefined,
      status: () => "idle" as const,
    });
    await expect(index.ready()).rejects.toThrow("listing failed");
    expect(index.isBuilt).toBe(false);
    fail = false;
    await index.ready();
    expect(index.isBuilt).toBe(true);
  });
});
