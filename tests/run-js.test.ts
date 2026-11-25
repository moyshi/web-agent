/**
 * Tests: run_js canvas tool.
 *  - RunJsBroker: one reply settles it, timeout, cancel, result normalization
 *  - dispatcher rules: empty code, box agent only its own box, unknown /
 *    ended / unsaved box, rejected save â†’ "fix the file first"
 *  - Engine transport: no page â†’ error right away; transient (never
 *    replayed) canvas.run_js carrying the newest main revision
 *  - CanvasMessageQueue.whenReady: waits for the newest page generation
 *  - tool registration: always allowed, description warns about submit
 *  - runtime.js __canvasRunJs: return value, logs, errors, DOM â†’ outerHTML
 */

import fs from "fs";
import os from "os";
import path from "path";
import vm from "vm";
import { describe, it, expect, vi, afterEach } from "vitest";
import { RunJsBroker, normalizeRunJsResult } from "@/agent/run-js";
import { CanvasToolDispatcher } from "@/agent/canvas-dispatcher";
import { CanvasStateStore } from "@/agent/canvas-state";
import { SessionStore } from "@/agent/session-store";
import { CanvasTurnTracker } from "@/agent/canvas-turn-tracker";
import { createTestPermissionStore, isCanvasTool, CANVAS_MCP_TOOL_NAMES } from "@/agent/permission-store";
import { RUN_JS_TOOL_DESCRIPTION } from "@/agent/canvas-mcp";
import { CANVAS_SYSTEM_PROMPT, BOX_AGENT_PROMPT } from "@/agent/system-prompt";
import { Engine } from "@/agent/engine";
import { AgentSdkRunner } from "@/agent/sdk-runner";
import { PermissionBroker } from "@/agent/permission-broker";
import { getSessionReplayBuffer } from "@/transport/replay-buffer";
import { CanvasMessageQueue } from "@/renderer/canvas-channel";
import { runJsInCanvas } from "@/app/session/[id]/hooks/use-canvas-bridge";
import type { RunJsResult, ServerEvent } from "@/protocol";

afterEach(() => {
  vi.useRealTimers();
});

// ------------------------------------------------------------ broker

describe("RunJsBroker", () => {
  it("the reply settles it; a late repeat is ignored", async () => {
    const broker = new RunJsBroker(1000);
    let id = "";
    const p = broker.run("s", (requestId) => {
      id = requestId;
    });
    expect(broker.deliver("s", id, { ok: true, result: 1, logs: ["a"] })).toBe(true);
    expect(broker.deliver("s", id, { ok: true, result: 2, logs: [] })).toBe(false);
    expect(await p).toEqual({ ok: true, result: 1, logs: ["a"] });
    expect(broker.pendingCount()).toBe(0);
  });

  it("a reply for another session does not settle the request", async () => {
    const broker = new RunJsBroker(1000);
    let id = "";
    const p = broker.run("s", (requestId) => {
      id = requestId;
    });
    expect(broker.deliver("other", id, { ok: true, logs: [] })).toBe(false);
    expect(broker.deliver("s", id, { ok: true, logs: [] })).toBe(true);
    await p;
  });

  it("times out with 'timed out'", async () => {
    vi.useFakeTimers();
    const broker = new RunJsBroker(10_000);
    let budget = 0;
    const p = broker.run("s", (_id, timeoutMs) => {
      budget = timeoutMs;
    });
    expect(budget).toBe(10_000);
    vi.advanceTimersByTime(10_000);
    expect(await p).toEqual({ ok: false, logs: [], error: "timed out" });
    expect(broker.pendingCount()).toBe(0);
  });

  it("a throwing publish fails the request at once", async () => {
    const broker = new RunJsBroker(1000);
    const out = await broker.run("s", () => {
      throw new Error("no hub");
    });
    expect(out).toEqual({ ok: false, logs: [], error: "no hub" });
  });

  it("cancelSession fails only that session's runs", async () => {
    const broker = new RunJsBroker(1000);
    const a = broker.run("s", () => {});
    let otherId = "";
    const b = broker.run("t", (id) => {
      otherId = id;
    });
    expect(broker.cancelSession("s", "session deleted")).toBe(1);
    expect(await a).toEqual({ ok: false, logs: [], error: "session deleted" });
    broker.deliver("t", otherId, { ok: true, logs: [] });
    expect((await b).ok).toBe(true);
  });

  it("normalizes untrusted replies", () => {
    expect(normalizeRunJsResult(null).ok).toBe(false);
    expect(normalizeRunJsResult({ ok: true, logs: [1] })).toEqual({ ok: true, result: null, logs: ["1"] });
    expect(normalizeRunJsResult({ ok: false })).toEqual({ ok: false, logs: [], error: "unknown error" });
  });
});

// ------------------------------------------------------------ dispatcher

function dispatcherWith(runJs?: (sid: string, box: string, code: string) => Promise<RunJsResult>) {
  const store = new SessionStore();
  store.registerSession("sr", { workspacePath: os.tmpdir() });
  const state = new CanvasStateStore();
  const turns = new CanvasTurnTracker();
  const calls: Array<[string, string, string]> = [];
  const dispatcher = new CanvasToolDispatcher({
    state,
    events: { emitActivity: () => {}, setStatus: () => {} },
    turns,
    runJs:
      runJs ??
      (async (sid, box, code) => {
        calls.push([sid, box, code]);
        return { ok: true, result: { box }, logs: ["hi"] };
      }),
  });
  return { dispatcher, state, turns, calls };
}

const run = async (d: CanvasToolDispatcher, args: Record<string, unknown>, caller?: string) =>
  JSON.parse(await d.execute("sr", "run_js", args, caller));

describe("run_js dispatcher rules", () => {
  it("main agent: runs on main and returns { ok, result, logs }", async () => {
    const { dispatcher, calls } = dispatcherWith();
    expect(await run(dispatcher, { code: "return 1" })).toEqual({ ok: true, result: { box: "main" }, logs: ["hi"] });
    expect(calls).toEqual([["sr", "main", "return 1"]]);
  });

  it("empty code is an error", async () => {
    const { dispatcher, calls } = dispatcherWith();
    const out = await run(dispatcher, { code: "   " });
    expect(out.ok).toBe(false);
    expect(out.error).toMatch(/non-empty/);
    expect(calls).toHaveLength(0);
  });

  it("a box agent may only target its own box", async () => {
    const { dispatcher, state, calls } = dispatcherWith();
    state.startBox("sr", "charts");
    state.setLastGood("sr", { protocol: 1, revision: 2, root: {} } as any, "charts");
    const toMain = await run(dispatcher, { code: "return 1" }, "charts");
    expect(toMain.ok).toBe(false);
    expect(toMain.error).toContain("own box");
    const toOther = await run(dispatcher, { code: "return 1", box: "other" }, "charts");
    expect(toOther.ok).toBe(false);
    const own = await run(dispatcher, { code: "return 1", box: "charts" }, "charts");
    expect(own.ok).toBe(true);
    expect(calls).toEqual([["sr", "charts", "return 1"]]);
  });

  it("the main agent may target any box; unknown / unsaved / ended boxes error", async () => {
    const { dispatcher, state, calls } = dispatcherWith();
    expect((await run(dispatcher, { code: "1", box: "nope" })).error).toContain('No box "nope"');
    state.startBox("sr", "charts");
    expect((await run(dispatcher, { code: "1", box: "charts" })).error).toContain("no saved page");
    state.setLastGood("sr", { protocol: 1, revision: 1, root: {} } as any, "charts");
    expect((await run(dispatcher, { code: "1", box: "charts" })).ok).toBe(true);
    state.endBox("sr", "charts", "completed");
    expect((await run(dispatcher, { code: "1", box: "charts" })).error).toContain("has ended");
    expect(calls).toHaveLength(1);
  });

  it("a rejected latest save â†’ 'fix the file first', nothing runs", async () => {
    const { dispatcher, turns, calls } = dispatcherWith();
    turns.markRejected("sr", "main", "bad tsx");
    const out = await run(dispatcher, { code: "return 1" });
    expect(out.ok).toBe(false);
    expect(out.error).toContain("fix the file first");
    expect(calls).toHaveLength(0);
  });

  it("a failed run comes back with its error", async () => {
    const { dispatcher } = dispatcherWith(async () => ({ ok: false, logs: ["x"], error: "timed out" }));
    expect(await run(dispatcher, { code: "while(1){}" })).toEqual({
      ok: false,
      result: null,
      logs: ["x"],
      error: "timed out",
    });
  });
});

// ------------------------------------------------------------ engine transport

function engineHarness() {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "wa-runjs-ws-"));
  const store = new SessionStore();
  const perms = createTestPermissionStore(
    path.join(fs.mkdtempSync(path.join(os.tmpdir(), "wa-runjs-")), "permissions.json")
  );
  const runner = new AgentSdkRunner({
    events: { emitActivity: () => {}, setStatus: () => {} },
    canvasTools: { execute: async () => "{}" },
    sessions: { getSession: () => ({ workspacePath: workspace }) },
    store: perms,
    broker: new PermissionBroker({ store: perms, emitRequest: () => {}, emitResolved: () => {} }),
    queryFn: async function* () {
      yield { type: "result", subtype: "success" };
    },
  });
  const engine = new Engine(store, perms, runner);
  const sid = `sess-runjs-${Math.random().toString(36).slice(2)}`;
  store.registerSession(sid, { workspacePath: workspace });
  return { engine, sid };
}

describe("Engine run_js transport", () => {
  it("no page open â†’ error right away", async () => {
    const { engine, sid } = engineHarness();
    const out = JSON.parse(await engine.executeCanvasTool(sid, "run_js", { code: "return 1" }));
    expect(out.ok).toBe(false);
    expect(out.error).toMatch(/page is not open/);
  });

  it("sends a transient canvas.run_js to the page; its reply resolves; never replayed", async () => {
    const { engine, sid } = engineHarness();
    const page: ServerEvent[] = [];
    engine.subscribe(sid, (e) => page.push(e));

    const pending = engine.executeCanvasTool(sid, "run_js", { code: "return document.title" });
    await new Promise((r) => setTimeout(r, 0));
    const reqA = page.find((e) => e.type === "canvas.run_js") as Extract<ServerEvent, { type: "canvas.run_js" }>;
    expect(reqA).toBeDefined();
    expect(reqA.payload).toMatchObject({ code: "return document.title", revision: 0, timeoutMs: 10_000 });
    expect(reqA.payload.box).toBeUndefined();

    // Not in the replay buffer: a reconnect never re-runs it.
    const buffered = getSessionReplayBuffer(sid).getEventsSince("") ?? [];
    expect(buffered.some((e) => e.type === "canvas.run_js")).toBe(false);

    expect(engine.deliverRunJsResult(sid, reqA.payload.requestId, { ok: true, result: "T", logs: [] })).toBe(true);
    expect(engine.deliverRunJsResult(sid, reqA.payload.requestId, { ok: true, result: "late", logs: [] })).toBe(false);
    expect(JSON.parse(await pending)).toEqual({ ok: true, result: "T", logs: [] });
  });
});

// ------------------------------------------------------------ channel

describe("CanvasMessageQueue.whenReady (newest page generation)", () => {
  it("waits for a document at â‰¥ the revision that said canvas.ready", async () => {
    const q = new CanvasMessageQueue(() => {});
    q.reset(1);
    q.markReady();
    await expect(q.whenReady(1, 100)).resolves.toBeUndefined();

    let done = false;
    const p = q.whenReady(2, 1000).then(() => {
      done = true;
    });
    q.reset(2); // save â†’ new iframe mounted, not ready yet
    await Promise.resolve();
    expect(done).toBe(false);
    q.markReady();
    await p;
    expect(done).toBe(true);
  });

  it("an old document saying ready does not satisfy a newer revision; times out", async () => {
    const q = new CanvasMessageQueue(() => {});
    q.reset(1);
    q.markReady();
    await expect(q.whenReady(3, 20)).rejects.toThrow("timed out");
  });

  it("runJsInCanvas posts run_js to the page and resolves with its reply", async () => {
    const sent: any[] = [];
    const q = new CanvasMessageQueue((m) => sent.push(m));
    q.reset(4);
    q.markReady();
    const pending = new Map<string, (r: RunJsResult) => void>();
    const p = runJsInCanvas(
      q,
      pending,
      { requestId: "r1", code: "return 2", revision: 4, timeoutMs: 1000 },
      Date.now() + 1000
    );
    await new Promise((r) => setTimeout(r, 0));
    expect(sent[0]).toMatchObject({ type: "run_js", id: "r1", code: "return 2" });
    pending.get("r1")!({ ok: true, result: 2, logs: [] });
    expect(await p).toEqual({ ok: true, result: 2, logs: [] });
  });

  it("runJsInCanvas resolves null when the newest page never gets ready", async () => {
    const q = new CanvasMessageQueue(() => {});
    q.reset(1);
    const out = await runJsInCanvas(
      q,
      new Map(),
      { requestId: "r2", code: "1", revision: 2, timeoutMs: 20 },
      Date.now() + 20
    );
    expect(out).toBeNull();
  });
});

// ------------------------------------------------------------ registration + prompt

describe("run_js registration and prompt", () => {
  it("is an always-allowed canvas tool", () => {
    expect(CANVAS_MCP_TOOL_NAMES).toContain("mcp__canvas__run_js");
    expect(isCanvasTool("mcp__canvas__run_js")).toBe(true);
  });

  it("description + prompt: DOM changes temporary, canvas.setState stays, never submit", () => {
    expect(RUN_JS_TOOL_DESCRIPTION).toContain("DOM changes are TEMPORARY");
    expect(RUN_JS_TOOL_DESCRIPTION).toContain("canvas.setState({ key: value })");
    expect(CANVAS_SYSTEM_PROMPT).toContain("useCanvasState");
    expect(CANVAS_SYSTEM_PROMPT).toContain("saved to state.json");
    expect(RUN_JS_TOOL_DESCRIPTION).toMatch(/Never use it to click a submitting button or call submit\(\)/);
    expect(RUN_JS_TOOL_DESCRIPTION).toContain("timed out");
    expect(CANVAS_SYSTEM_PROMPT).toContain("run_js({ code })");
    expect(CANVAS_SYSTEM_PROMPT).toMatch(/Never call submit\(\)\/submitForm\(\)/);
    expect(CANVAS_SYSTEM_PROMPT).toContain("fully reloads the live page");
    expect(BOX_AGENT_PROMPT).toContain('run_js({ code, box: "NAME" })');
  });

  it("purpose: small changes and clicks go through run_js, not a re-save", () => {
    expect(CANVAS_SYSTEM_PROMPT).toContain("SMALL CHANGES AND CLICKS: USE run_js, NOT A SAVE");
    expect(CANVAS_SYSTEM_PROMPT).toContain("instead of re-editing the entry file");
    expect(RUN_JS_TOOL_DESCRIPTION).toContain("Use it for every small change or click on the current screen");
    expect(RUN_JS_TOOL_DESCRIPTION).toContain("instead of re-editing the entry file");
    expect(BOX_AGENT_PROMPT).toContain("SMALL CHANGES AND CLICKS");
  });
});

// ------------------------------------------------------------ runtime.js

/** Loads public/canvas/runtime.js in a minimal fake window and returns __canvasRunJs. */
function loadRuntime() {
  class FakeNode {
    nodeType = 1;
    constructor(public outerHTML: string) {}
  }
  const logs: unknown[] = [];
  const listeners: Record<string, Function[]> = {};
  const docListeners: Record<string, Function[]> = {};
  const win: any = {
    __sessionId: "s",
    parent: { postMessage: () => {} },
    addEventListener: (t: string, f: Function) => (listeners[t] ||= []).push(f),
    location: { origin: "http://x" },
  };
  const doc: any = {
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: (t: string, f: Function) => (docListeners[t] ||= []).push(f),
    body: {},
    documentElement: {},
  };
  const sandbox: any = {
    window: win,
    document: doc,
    Node: FakeNode,
    console: { log: (...a: unknown[]) => logs.push(a), info() {}, warn() {}, error() {}, debug() {} },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    URL,
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    },
    requestAnimationFrame: (f: Function) => setTimeout(f, 0),
  };
  sandbox.globalThis = sandbox;
  Object.assign(win, { document: doc, console: sandbox.console });
  const src = fs.readFileSync(path.join(process.cwd(), "public", "canvas", "runtime.js"), "utf8");
  const ctx = vm.createContext(sandbox);
  // runtime.js assigns onto `window`; make `window` the global too so free
  // references resolve the same way they do in a browser.
  Object.assign(sandbox, win);
  sandbox.window = sandbox;
  vm.runInContext(src, ctx);
  return { runJs: sandbox.__canvasRunJs as (code: string) => Promise<any>, FakeNode, sandbox, docListeners };
}

describe("runtime.js form submit", () => {
  /** Dispatches a fake submit event for a form with the given action attribute. */
  function submitEvent(docListeners: Record<string, Function[]>, action: string | null) {
    let prevented = false;
    const e = {
      target: { getAttribute: (n: string) => (n === "action" ? action : null) },
      preventDefault: () => {
        prevented = true;
      },
    };
    for (const f of docListeners.submit ?? []) f(e);
    return prevented;
  }

  it("blocks the native submit of canvas forms (it would reload the iframe and wipe run_js state)", () => {
    const { docListeners } = loadRuntime();
    expect(submitEvent(docListeners, null)).toBe(true);
    expect(submitEvent(docListeners, "")).toBe(true);
  });

  it("leaves forms with an explicit action alone", () => {
    const { docListeners } = loadRuntime();
    expect(submitEvent(docListeners, "https://example.com/search")).toBe(false);
  });
});

describe("runtime.js __canvasRunJs", () => {
  it("returns the awaited value, captured console output, and errors with stack", async () => {
    const { runJs } = loadRuntime();
    expect(typeof runJs).toBe("function");
    expect(await runJs("console.log('a', {b:1}); await null; return {x: 2}")).toEqual({
      ok: true,
      result: { x: 2 },
      logs: ['a {"b":1}'],
    });
    expect(await runJs("return undefined")).toMatchObject({ ok: true, result: null });

    const thrown = await runJs("throw new Error('boom')");
    expect(thrown.ok).toBe(false);
    expect(thrown.error).toContain("boom");

    const syntax = await runJs("return (");
    expect(syntax.ok).toBe(false);
    expect(syntax.error).toMatch(/SyntaxError/);
  });

  it("DOM nodes become outerHTML; big results are capped at ~10 KB", async () => {
    const { runJs, sandbox } = loadRuntime();
    sandbox.__el = new sandbox.Node("<b>hi</b>");
    expect((await runJs("return window.__el")).result).toBe("<b>hi</b>");
    const big = await runJs("return 'x'.repeat(50000)");
    expect(big.ok).toBe(true);
    expect(typeof big.result).toBe("string");
    expect(big.result.length).toBeLessThan(10_400);
    expect(big.result).toContain("[truncated");
  });
});
