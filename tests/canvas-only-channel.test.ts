/**
 * Tests: canvas-only channel — the user reads only the canvas.
 *  - CanvasTurnTracker state machine
 *  - SDK Stop hook blocks ONCE when the canvas is stale or the last save
 *    was rejected (main + box queries)
 *  - box input (sendToBox) is new input for the box canvas
 */

import fs from "fs";
import os from "os";
import path from "path";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Engine } from "@/agent/engine";
import { SessionStore } from "@/agent/session-store";
import {
  WATCH_DEBOUNCE_MS,
  canvasWatcherManager,
  defaultCanvasWatcherManager,
} from "@/agent/canvas-watcher";
import type { ServerEvent } from "@/protocol";
import {
  CanvasTurnTracker,
  STOP_REASON_NOT_RENDERED,
  type CanvasTurnState,
} from "@/agent/canvas-turn-tracker";
import { AgentSdkRunner, type SdkQueryFn } from "@/agent/sdk-runner";
import { withApiKey } from "./helpers/api-key-query";
import { createTestPermissionStore } from "@/agent/permission-store";
import { PermissionBroker } from "@/agent/permission-broker";
import { BOX_AGENT_PROMPT, CANVAS_SYSTEM_PROMPT } from "@/agent/system-prompt";

describe("CanvasTurnTracker", () => {
  it("input → stale; valid save → fresh; rejected save is kept until the next valid one", () => {
    const t = new CanvasTurnTracker();
    expect(t.state("s", "main")).toEqual({ saved: false });
    t.markSaved("s", "main");
    expect(t.state("s", "main")).toEqual({ saved: true });
    t.markInput("s", "main");
    expect(t.state("s", "main")).toEqual({ saved: false });
    t.markRejected("s", "main", "No main.html");
    expect(t.state("s", "main")).toEqual({ saved: false, rejected: "Canvas save rejected: No main.html" });
    t.markSaved("s", "main");
    expect(t.state("s", "main")).toEqual({ saved: true });
  });

  it("is per session and per agent dir; clearSession forgets a session", () => {
    const t = new CanvasTurnTracker();
    t.markSaved("s", "main");
    expect(t.state("s", "charts").saved).toBe(false);
    expect(t.state("other", "main").saved).toBe(false);
    t.clearSession("s");
    expect(t.state("s", "main").saved).toBe(false);
  });
});

describe("prompts", () => {
  it("rule 0 reaches the main agent and, scoped to its box, every box agent", () => {
    expect(CANVAS_SYSTEM_PROMPT).toContain("0. THE CANVAS IS YOUR SCREEN");
    expect(BOX_AGENT_PROMPT).toContain("0. THE CANVAS IS YOUR SCREEN");
    expect(BOX_AGENT_PROMPT).toContain("Rule 0 applies to your box");
    expect(BOX_AGENT_PROMPT).toMatch(/report goes to the main agent, not the user/);
  });
});

// ------------------------------------------------------------ Stop hook

function runnerWith(state: (sid: string, dir: string) => CanvasTurnState) {
  const store = createTestPermissionStore(
    path.join(fs.mkdtempSync(path.join(os.tmpdir(), "wa-coc-")), "permissions.json")
  );
  const calls: Array<{ prompt: unknown; options: any }> = [];
  const marked: Array<[string, string]> = [];
  const queryFn: SdkQueryFn = async function* (params: any) {
    calls.push(params);
    yield { type: "result", subtype: "success" };
  };
  const runner = new AgentSdkRunner({
    store,
    broker: new PermissionBroker({ store, emitRequest: () => {}, emitResolved: () => {} }),
    events: { emitActivity: () => {}, setStatus: () => {} },
    canvasTools: {
      execute: async () => "{}",
      markCanvasInput: (sid, dir) => marked.push([sid, dir]),
      canvasTurnState: state,
    },
    sessions: { getSession: () => ({ workspacePath: process.cwd(), started: true }) },
    queryFn: withApiKey(queryFn),
  });
  return { runner, calls, marked };
}

describe("canvas Stop hook", () => {
  it("each user turn marks main input; the hook blocks a stale canvas once", async () => {
    let state: CanvasTurnState = { saved: false };
    const { runner, calls, marked } = runnerWith(() => state);
    await runner.submit("s1", "hi");
    expect(marked).toEqual([["s1", "main"]]);

    const hook = calls[0].options.hooks.Stop[0].hooks[0];
    expect(await hook({ hook_event_name: "Stop", stop_hook_active: false })).toEqual({
      decision: "block",
      reason: STOP_REASON_NOT_RENDERED,
    });
    // already continuing because of this hook → always allowed to stop
    expect(await hook({ hook_event_name: "Stop", stop_hook_active: true })).toEqual({});

    state = { saved: true };
    expect(await hook({ hook_event_name: "Stop", stop_hook_active: false })).toEqual({});
  });

  it("a rejected save blocks with its error, even after an earlier valid save", async () => {
    const { runner, calls } = runnerWith(() => ({ saved: true, rejected: "Canvas save rejected: bad tsx" }));
    await runner.submit("s2", "hi");
    const out = await calls[0].options.hooks.Stop[0].hooks[0]({ stop_hook_active: false });
    expect(out.decision).toBe("block");
    expect(out.reason).toContain("Canvas save rejected: bad tsx");
    expect(out.reason).toContain("Fix the file");
  });

  it("box queries get the guard on their own box dir", async () => {
    const seen: string[] = [];
    const { runner, calls, marked } = runnerWith((_sid, dir) => {
      seen.push(dir);
      return { saved: false };
    });
    await runner.submit("s3", "go");
    const spawn = calls[0].options.hooks.PreToolUse[0].hooks[0];
    await spawn({ tool_input: { subagent_type: "canvas-box", prompt: "BOX: charts\ndraw" } });
    await runner.settleBoxes("s3");

    expect(marked).toContainEqual(["s3", "charts"]);
    const boxCall = calls.find((c) => c.options.persistSession === false)!;
    const out = await boxCall.options.hooks.Stop[0].hooks[0]({ stop_hook_active: false });
    expect(out.decision).toBe("block");
    expect(seen).toContain("charts");
  });
});

// ------------------------------------- Stop hook vs the watcher's debounce

describe("canvas turn state sees saves still in the watcher debounce", () => {
  const sid = "sess-flush";
  let workspace: string;
  let engine: Engine;
  let envelopes: ServerEvent[];

  const mainFile = () => path.join(workspace, ".claude", "web-agent", "canvas", sid, "main", "main.html");
  const write = (html: string) => {
    fs.mkdirSync(path.dirname(mainFile()), { recursive: true });
    fs.writeFileSync(mainFile(), html);
  };
  const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

  beforeEach(() => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), "wa-flush-ws-"));
    // Own sidecar dir per test: sidecars are central, and every test reuses `sid`.
    const store = new SessionStore(fs.mkdtempSync(path.join(os.tmpdir(), "wa-flush-sessions-")));
    const perms = createTestPermissionStore(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "wa-flush-")), "p.json"));
    const runner = new AgentSdkRunner({
      store: perms,
      broker: new PermissionBroker({ store: perms, emitRequest: () => {}, emitResolved: () => {} }),
      events: { emitActivity: () => {}, setStatus: () => {} },
      canvasTools: { execute: async () => "{}" },
      sessions: { getSession: () => ({ workspacePath: workspace }) },
      queryFn: async function* () {},
    });
    engine = new Engine(store, perms, runner);
    store.registerSession(sid, { workspacePath: workspace });
    envelopes = [];
    engine.subscribe(sid, (e) => envelopes.push(e));
    engine.ensureWatcher(sid);
  });

  afterEach(() => {
    defaultCanvasWatcherManager.stop(workspace);
  });

  it("a save made right before the turn ends counts (no false 'not rendered')", async () => {
    engine.markCanvasInput(sid, "main");
    await tick(20);
    write("<div>fresh outcome</div>");
    // The Stop hook runs at once — long before the 150ms debounce fires.
    expect(await engine.canvasTurnState(sid, "main")).toEqual({ saved: true });
    expect(envelopes.filter((e) => e.type === "tree.snapshot")).toHaveLength(1);
    // the debounced fs event that follows is noise: no second snapshot
    await tick(WATCH_DEBOUNCE_MS + 150);
    expect(envelopes.filter((e) => e.type === "tree.snapshot")).toHaveLength(1);
  });

  it("re-saving identical content is a save", async () => {
    write("<div>same</div>");
    canvasWatcherManager.get(workspace)!.processAgentDir(sid, "main");
    engine.markCanvasInput(sid, "main");
    await tick(20);
    write("<div>same</div>");
    const later = new Date(Date.now() + 1000);
    fs.utimesSync(mainFile(), later, later);
    expect(await engine.canvasTurnState(sid, "main")).toEqual({ saved: true });
  });

  it("no write since the input stays 'not rendered' (nothing re-read, no toast)", async () => {
    write("<div>old</div>");
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(mainFile(), old, old);
    canvasWatcherManager.get(workspace)!.processAgentDir(sid, "main");
    envelopes.length = 0;
    engine.markCanvasInput(sid, "main");
    expect(await engine.canvasTurnState(sid, "main")).toEqual({ saved: false });
    expect(envelopes).toHaveLength(0);
  });

  it("no canvas file at all stays 'not rendered', not rejected", async () => {
    engine.markCanvasInput(sid, "main");
    expect(await engine.canvasTurnState(sid, "main")).toEqual({ saved: false });
  });
});

// ------------------------------------------------------------ box input

describe("box input and the canvas-only channel", () => {
  it("input sent to a live box agent marks that box's canvas stale", async () => {
    const store = createTestPermissionStore(
      path.join(fs.mkdtempSync(path.join(os.tmpdir(), "wa-coc-")), "permissions.json")
    );
    const marked: Array<[string, string]> = [];
    let spawn: ((input: unknown) => Promise<unknown>) | undefined;
    const queryFn: SdkQueryFn = (params: any) =>
      (async function* () {
        if (params.options.persistSession === false) {
          // box query: stays open until its input ends (streaming input)
          for await (const _ of params.prompt as AsyncIterable<unknown>) {
            yield { type: "result", subtype: "success", result: "ok" };
          }
          return;
        }
        spawn = params.options.hooks.PreToolUse[0].hooks[0];
        yield { type: "result", subtype: "success" };
      })();
    const runner = new AgentSdkRunner({
      store,
      broker: new PermissionBroker({ store, emitRequest: () => {}, emitResolved: () => {} }),
      events: { emitActivity: () => {}, setStatus: () => {} },
      canvasTools: { execute: async () => "{}", markCanvasInput: (sid, dir) => marked.push([sid, dir]) },
      sessions: { getSession: () => ({ workspacePath: process.cwd(), started: true }) },
      queryFn: withApiKey(queryFn),
    });
    await runner.submit("s4", "go");
    await spawn!({ tool_input: { subagent_type: "canvas-box", prompt: "BOX: charts\ndraw" } });
    await new Promise((r) => setTimeout(r, 10));
    marked.length = 0;
    expect(runner.sendToBox("s4", "charts", "[Slide Action: next]")).toBe("turn");
    expect(marked).toEqual([["s4", "charts"]]);
    runner.close("s4");
  });
});
