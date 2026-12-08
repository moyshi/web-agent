/**
 * Tests: Sub-agent portal boxes
 *
 * box names · gateway inbox · per-box viewport + hidden ·
 * BoxTracker bind/end · engine box lifecycle (watcher → box.state,
 * frame document, bootstrap boxes, Interrupt vs Interrupt All) ·
 * runner streaming channel kept alive by background box agents.
 */

import fs from "fs";
import os from "os";
import path from "path";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  MAIN_BOX,
  normalizeBox,
  isValidBoxName,
  boxFromSpawnPrompt,
} from "@/agent/box-names";
import { CanvasStateStore } from "@/agent/canvas-state";
import { BackgroundTasks } from "@/agent/background-tasks";
import { Engine } from "@/agent/engine";
import { SessionStore } from "@/agent/session-store";
import { AgentSdkRunner, type SdkQueryFn } from "@/agent/sdk-runner";
import { withApiKey } from "./helpers/api-key-query";
import { PermissionBroker } from "@/agent/permission-broker";
import { createTestPermissionStore } from "@/agent/permission-store";
import { canvasWatcherManager, defaultCanvasWatcherManager } from "@/agent/canvas-watcher";
import { buildIframeDocument } from "@/renderer/iframe-document";
import { BOX_AGENT_PROMPT, CANVAS_SYSTEM_PROMPT, buildBoxAgentPrompt } from "@/agent/system-prompt";
import { sessionThemeOrClassic } from "@/agent/themes";
const CLASSIC = sessionThemeOrClassic(undefined);
import type { ServerEvent } from "@/protocol";

const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// ---------------------------------------------------------------- names

describe("box names", () => {
  it("normalizes the optional box arg", () => {
    expect(normalizeBox(undefined)).toBe(MAIN_BOX);
    expect(normalizeBox("")).toBe(MAIN_BOX);
    expect(normalizeBox("main")).toBe(MAIN_BOX);
    expect(normalizeBox("research-1")).toBe("research-1");
    expect(() => normalizeBox("../etc")).toThrow(/Invalid box name/);
    expect(() => normalizeBox("Has Space")).toThrow();
    expect(isValidBoxName("main")).toBe(false);
  });

  it("reads the box from a spawn prompt's first line", () => {
    expect(boxFromSpawnPrompt("BOX: research\nDig into X")).toBe("research");
    expect(boxFromSpawnPrompt("\n  box: Charts \nmore")).toBe("charts");
    expect(boxFromSpawnPrompt("Do X\nBOX: late")).toBeUndefined();
  });
});

// ------------------------------------------------------------ viewport

describe("CanvasStateStore per-box viewport", () => {
  it("keeps the last-known size when a box is hidden", () => {
    const s = new CanvasStateStore();
    s.setViewport("s1", { width: 400, height: 300 }, "a");
    s.setViewport("s1", { width: 0, height: 0, hidden: true }, "a");
    expect(s.getViewport("s1", "a")).toEqual({ width: 400, height: 300, hidden: true });
    s.setViewport("s1", { width: 1200, height: 700 });
    expect(s.getViewport("s1")).toEqual({ width: 1200, height: 700 });
  });
});

// ------------------------------------------------------------- tracker

describe("BackgroundTasks", () => {
  it("counts backgrounded agent tasks until their notification", () => {
    const t = new BackgroundTasks();
    t.observe({ type: "system", subtype: "task_started", task_id: "t1", tool_use_id: "tu_1", is_backgrounded: true, task_type: "local_agent" });
    expect(t.hasBackgroundWork()).toBe(true);
    t.observe({ type: "system", subtype: "task_notification", task_id: "t1", tool_use_id: "tu_1", status: "completed" });
    expect(t.hasBackgroundWork()).toBe(false);
  });

  it("ignores foreground / ambient tasks; task_updated can background and settle one", () => {
    const t = new BackgroundTasks();
    t.observe({ type: "system", subtype: "task_started", task_id: "fg" });
    t.observe({ type: "system", subtype: "task_started", task_id: "amb", is_backgrounded: true, ambient: true });
    expect(t.hasBackgroundWork()).toBe(false);
    t.observe({ type: "system", subtype: "task_updated", task_id: "fg", patch: { is_backgrounded: true } });
    expect(t.hasBackgroundWork()).toBe(true);
    t.observe({ type: "system", subtype: "task_updated", task_id: "fg", patch: { status: "killed" } });
    expect(t.hasBackgroundWork()).toBe(false);
  });
});

describe("CanvasStateStore box lifecycle", () => {
  it("running → ended(status) → running again; each transition only from its source", () => {
    const s = new CanvasStateStore();
    expect(s.getBox("s1", "a")).toBeUndefined();
    expect(s.endBox("s1", "a", "completed")).toBe(false); // unknown box: no end
    expect(s.startBox("s1", "a")).toBe(true);
    expect(s.startBox("s1", "a")).toBe(false); // already running
    expect(s.getBox("s1", "a")).toEqual({ name: "a", revision: 0, kind: "running" });
    expect(s.endBox("s1", "a", "stopped")).toBe(true);
    // the FIRST end wins: a later report (e.g. the aborted query's) changes nothing
    expect(s.endBox("s1", "a", "completed")).toBe(false);
    expect(s.getBox("s1", "a")).toEqual({ name: "a", revision: 0, kind: "ended", status: "stopped" });
    expect(s.startBox("s1", "a")).toBe(true);
    expect(s.isBoxRunning("s1", "a")).toBe(true);
  });

  it("a box's revision is its last-good tree's revision (one source of truth)", () => {
    const s = new CanvasStateStore();
    s.startBox("s1", "a");
    s.setLastGood("s1", { protocol: 1, revision: 3, root: {} } as any, "a");
    expect(s.getBox("s1", "a")?.revision).toBe(3);
    expect(s.nextRevision("s1", "a")).toBe(4);
    s.endBox("s1", "a", "completed");
    s.startBox("s1", "a");
    expect(s.listBoxes("s1")).toEqual([{ name: "a", revision: 3, kind: "running" }]);
  });
});

// -------------------------------------------------------------- prompts

describe("two-tier prompts", () => {
  it("main prompt documents the mechanic; box prompt is the protocol for its own dir", () => {
    expect(CANVAS_SYSTEM_PROMPT).toContain('data-canvas-box="NAME"');
    expect(CANVAS_SYSTEM_PROMPT).toContain('subagent_type: "canvas-box"');
    expect(BOX_AGENT_PROMPT).toContain("canvas/SESSION_DIR/NAME/");
    expect(BOX_AGENT_PROMPT).not.toContain("SESSION_DIR/main/");
    const concrete = buildBoxAgentPrompt("charts", "sess-42", CLASSIC);
    expect(concrete).toContain(".claude/web-agent/canvas/sess-42/charts/");
    expect(concrete).not.toContain("SESSION_DIR");
    expect(concrete).not.toContain("NAME");
    expect(BOX_AGENT_PROMPT).toContain('run_js({ code, box: "NAME" })');
    expect(BOX_AGENT_PROMPT).not.toContain("wait(");
    expect(BOX_AGENT_PROMPT).not.toContain("data-canvas-box");
  });

  it("box iframe documents carry window.__canvasBox", () => {
    const doc = buildIframeDocument({ html: "<p>x</p>", sessionId: "s1", serverOrigin: "http://h", agentDir: "a", box: "a" });
    expect(doc).toContain('window.__canvasBox = "a"');
    expect(doc).toContain("/api/canvas/files/s1/a/");
    expect(buildIframeDocument({ html: "<p>x</p>", sessionId: "s1" })).not.toContain("__canvasBox");
  });
});

// -------------------------------------------------------------- engine

interface EngineHarness {
  engine: Engine;
  envelopes: ServerEvent[];
  workspace: string;
}

function createEngineHarness(): EngineHarness {
  const workspace = tempDir("wa-boxes-ws-");
  const store = new SessionStore();
  const perms = createTestPermissionStore(path.join(tempDir("wa-boxes-"), "permissions.json"));
  const envelopes: ServerEvent[] = [];
  let engineRef: Engine | undefined;
  const runner = new AgentSdkRunner({
    events: {
      emitActivity: (id, p) => engineRef?.emitActivity(id, p),
      setStatus: (id, s, m, model) => engineRef?.setStatus(id, s, m, model),
    },
    canvasTools: { execute: async () => "{}" },
    sessions: { getSession: () => ({ workspacePath: workspace }) },
    store: perms,
    broker: new PermissionBroker({ store: perms, emitRequest: () => {}, emitResolved: () => {} }),
    queryFn: withApiKey(async function* () {
      yield { type: "result", subtype: "success" };
    } as SdkQueryFn),
  });
  const engine = new Engine(store, perms, runner);
  engineRef = engine;
  store.registerSession("sess-box", { workspacePath: workspace });
  engine.subscribe("sess-box", (e) => envelopes.push(e));
  engine.ensureWatcher("sess-box");
  return { engine, envelopes, workspace };
}

function writeBox(workspace: string, box: string, html: string): void {
  const dir = path.join(workspace, ".claude", "web-agent", "canvas", "sess-box", box);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "main.html"), html);
}

function boxEvents(envelopes: ServerEvent[]) {
  return envelopes.filter((e) => e.type === "box.state") as Array<Extract<ServerEvent, { type: "box.state" }>>;
}

describe("Engine portal boxes", () => {
  let h: EngineHarness;

  beforeEach(() => {
    h = createEngineHarness();
  });

  afterEach(() => {
    defaultCanvasWatcherManager.stop(h.workspace);
  });

  it("stale box dirs stay inert until the box is bound; then saves emit box.state, never tree.snapshot", () => {
    writeBox(h.workspace, "research", "<div>old run</div>");
    const watcher = canvasWatcherManager.get(h.workspace)!;
    watcher.processAgentDir("sess-box", "research");
    expect(boxEvents(h.envelopes)).toHaveLength(0);

    h.engine.bindBox("sess-box", "research");
    const bound = boxEvents(h.envelopes);
    expect(bound).toHaveLength(1);
    expect(bound[0].payload).toMatchObject({ box: "research", revision: 1 });
    expect(bound[0].agentId).toBe("research");

    writeBox(h.workspace, "research", "<div>fresh</div>");
    watcher.processAgentDir("sess-box", "research");
    const after = boxEvents(h.envelopes);
    expect(after[after.length - 1].payload).toMatchObject({ box: "research", revision: 2 });
    expect(h.envelopes.some((e) => e.type === "tree.snapshot")).toBe(false);

    const doc = h.engine.buildBoxDocument("sess-box", "research", "http://localhost:3000");
    expect(doc).toContain("fresh");
    expect(doc).toContain('window.__canvasBox = "research"');
  });

  it("binding a box with no file yet announces revision 0 (fallback stays)", () => {
    h.engine.bindBox("sess-box", "charts");
    expect(boxEvents(h.envelopes)[0].payload).toEqual({ box: "charts", revision: 0 });
    expect(h.engine.buildBoxDocument("sess-box", "charts", "http://x")).toBeUndefined();
  });

  it("box input goes to that box agent's own session as its next message (never to main, no status pill)", () => {
    h.engine.bindBox("sess-box", "notes");
    h.engine.setCanvasViewport("sess-box", { width: 380, height: 260 }, "notes");
    const toBox = vi.spyOn(h.engine.runner, "sendToBox").mockReturnValue("turn");
    const toMain = vi.spyOn(h.engine.runner, "send");
    const sent = h.engine.submitSlideAction("sess-box", "notes", { action: "ok" });
    expect(sent.mode).toBe("turn");
    expect(toBox).toHaveBeenCalledWith("sess-box", "notes", "[Slide Action: ok] (box 380x260)");
    expect(toMain).not.toHaveBeenCalled();
    expect(h.envelopes.some((e) => e.type === "session.status")).toBe(false);
  });

  it("Activity composer: typed text goes as-is to main or to a live box; ended box refused", () => {
    h.engine.bindBox("sess-box", "notes");
    const toBox = vi.spyOn(h.engine.runner, "sendToBox").mockReturnValue("steered");
    const toMain = vi.spyOn(h.engine.runner, "send").mockReturnValue({ steered: false, turn: Promise.resolve() });
    expect(h.engine.sendAgentMessage("sess-box", "notes", "  make it blue ").mode).toBe("steered");
    expect(toBox).toHaveBeenCalledWith("sess-box", "notes", "make it blue");
    expect(toMain).not.toHaveBeenCalled();
    expect(h.engine.sendAgentMessage("sess-box", "main", "hi main").mode).toBe("turn");
    expect(toMain).toHaveBeenCalledWith("sess-box", "hi main");
    h.engine.endBox("sess-box", "notes", "completed");
    expect(h.engine.sendAgentMessage("sess-box", "notes", "still there?").mode).toBe("ended");
    expect(h.engine.sendAgentMessage("sess-box", "ghost", "x").mode).toBe("ended");
    expect(toBox).toHaveBeenCalledTimes(1);
  });

  it("a running box with no agent (server restart) refuses input and keeps no pending lock", () => {
    h.engine.bindBox("sess-box", "notes"); // record running, no BoxRun in the runner
    const sent = h.engine.submitSlideAction("sess-box", "notes", { action: "ok" }, "Building…");
    expect(sent.mode).toBe("ended");
    expect(h.engine.listBoxes("sess-box").find((b) => b.box === "notes")?.pending).toBeUndefined();
  });

  it("a delivered box action keeps its pending text for a page opened later", () => {
    h.engine.bindBox("sess-box", "notes");
    vi.spyOn(h.engine.runner, "sendToBox").mockReturnValue("turn");
    h.engine.submitSlideAction("sess-box", "notes", { action: "ok" }, "Building…");
    expect(h.engine.listBoxes("sess-box").find((b) => b.box === "notes")?.pending).toBe("Building…");
  });

  it("input for an unknown box is refused (ended)", () => {
    expect(h.engine.submitSlideAction("sess-box", "ghost", { action: "x" }).mode).toBe("ended");
  });

  it("invalid box names are rejected by the tool", async () => {
    const out = await h.engine.executeCanvasTool("sess-box", "run_js", { code: "return 1", box: "../x" });
    expect(out).toContain("Invalid box name");
  });

  it("endBox marks the box ended and refuses further input", () => {
    h.engine.bindBox("sess-box", "a");
    h.engine.endBox("sess-box", "a", "completed");
    const last = boxEvents(h.envelopes).pop()!;
    expect(last.payload).toMatchObject({ box: "a", ended: "completed" });
    expect(h.engine.submitSlideAction("sess-box", "a", { action: "x" }).mode).toBe("ended");
    const boot = h.engine.createBootstrapEnvelope("sess-box");
    expect(boot.payload.boxes).toEqual([{ box: "a", revision: 0, ended: "completed" }]);
  });

  it("Interrupt All ends every box", async () => {
    h.engine.bindBox("sess-box", "a");
    h.engine.bindBox("sess-box", "b");
    await h.engine.interruptAll("sess-box");
    expect(h.engine.listBoxes("sess-box").every((b) => b.ended === "stopped")).toBe(true);
    const statuses = h.envelopes.filter((e) => e.type === "session.status").map((e) => (e.payload as any).nativeStatus);
    expect(statuses).toContain("interrupted");
  });

  it("■ interruptBox stops one box only; other boxes keep taking input", () => {
    h.engine.bindBox("sess-box", "a");
    h.engine.bindBox("sess-box", "b");
    h.engine.interruptBox("sess-box", "a");
    const ended = Object.fromEntries(h.engine.listBoxes("sess-box").map((x) => [x.box, x.ended]));
    expect(ended.a).toBe("stopped");
    expect(ended.b).toBeFalsy();
    expect(h.engine.submitSlideAction("sess-box", "a", { action: "x" }).mode).toBe("ended");
    const toBox = vi.spyOn(h.engine.runner, "sendToBox").mockReturnValue("turn");
    expect(h.engine.submitSlideAction("sess-box", "b", { action: "alive" }).mode).toBe("turn");
    expect(toBox).toHaveBeenCalledWith("sess-box", "b", "[Slide Action: alive]");
    expect(() => h.engine.interruptBox("sess-box", "a")).toThrow(/No running sub-agent/);
  });
});


// -------------------------------------------------------------- runner
// Box agents run as their OWN queries, so ⏸
// Interrupt on the main query never kills them (live test 2026-11-08
// showed query.interrupt() kills in-query background tasks).

interface RunnerHarness {
  runner: AgentSdkRunner;
  statuses: string[];
  boxCalls: string[];
  mainPrompts: string[];
  boxPrompts: string[];
  hookResults: any[];
  releaseBox: (report: string) => void;
  /** What the next MAIN turn does: spawn calls to fire through the hook. */
  nextSpawns: Array<Record<string, unknown>>;
}

async function firstUserText(prompt: unknown): Promise<string> {
  if (typeof prompt === "string") return prompt;
  const first = await (prompt as AsyncIterable<any>)[Symbol.asyncIterator]().next();
  return String(first.value?.message?.content ?? "");
}

function createRunnerHarness(): RunnerHarness {
  const perms = createTestPermissionStore(path.join(tempDir("wa-boxrun-"), "permissions.json"));
  const h: RunnerHarness = {
    runner: undefined as unknown as AgentSdkRunner,
    statuses: [],
    boxCalls: [],
    mainPrompts: [],
    boxPrompts: [],
    hookResults: [],
    releaseBox: () => {},
    nextSpawns: [],
  };
  let gate: Promise<string> = new Promise(() => {});
  const resetGate = () => {
    gate = new Promise<string>((resolve) => {
      h.releaseBox = resolve;
    });
  };
  resetGate();

  const queryFn: SdkQueryFn = (params) => {
    const options = params.options as any;
    const isBox = options.persistSession === false;
    return (async function* () {
      if (isBox) {
        // Like the real SDK in streaming-input mode: one turn per user
        // message, open until the input ends or the query is aborted.
        const input = (params.prompt as AsyncIterable<any>)[Symbol.asyncIterator]();
        const signal = options.abortController.signal as AbortSignal;
        const aborted = new Promise<never>((_, reject) =>
          signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true })
        );
        aborted.catch(() => {});
        let first = true;
        while (true) {
          const next = await Promise.race([input.next(), aborted]);
          if (next.done) return;
          const text = String(next.value?.message?.content ?? "");
          h.boxPrompts.push(text);
          const report = first ? await Promise.race([gate, aborted]) : `echo: ${text}`;
          first = false;
          yield { type: "assistant", message: { content: [{ type: "text", text: "box working" }] } };
          yield { type: "result", subtype: "success", result: report };
        }
      }
      h.mainPrompts.push(await firstUserText(params.prompt));
      const hook = options.hooks.PreToolUse[0].hooks[0];
      for (const toolInput of h.nextSpawns.splice(0)) {
        h.hookResults.push(await hook({ tool_name: "Agent", tool_input: toolInput }));
      }
      yield { type: "result", subtype: "success" };
    })();
  };

  h.runner = new AgentSdkRunner({
    store: perms,
    broker: new PermissionBroker({ store: perms, emitRequest: () => {}, emitResolved: () => {} }),
    events: {
      emitActivity: () => {},
      setStatus: (_sid, s) => h.statuses.push(s),
      bindBox: (_sid, box) => h.boxCalls.push(`bind:${box}`),
      endBox: (_sid, box, st) => h.boxCalls.push(`end:${box}:${st}`),
    },
    canvasTools: { execute: async () => "{}" },
    sessions: {
      getSession: () => ({ workspacePath: process.cwd(), model: "m" }),
      getBoxViewport: () => ({ width: 420, height: 300 }),
    },
    queryFn: withApiKey(queryFn),
  });
  return h;
}

const BOX_SPAWN = { subagent_type: "canvas-box", run_in_background: true, prompt: "BOX: research\nfind facts" };

describe("AgentSdkRunner box agents", () => {
  let h: RunnerHarness;
  beforeEach(() => {
    h = createRunnerHarness();
  });

  it("intercepts a canvas-box spawn and runs it as its own query", async () => {
    h.nextSpawns.push(BOX_SPAWN);
    await h.runner.submit("sess-a", "spawn a box");
    await tick();
    expect(h.boxCalls).toEqual(["bind:research"]);
    expect(h.runner.runningBoxes("sess-a")).toEqual(["research"]);
    expect(h.boxPrompts[0]).toContain("BOX: research");
    const out = h.hookResults[0].hookSpecificOutput;
    expect(out.permissionDecision).toBe("deny");
    expect(out.permissionDecisionReason).toContain("Not an error");
    // the main query is closed (no in-query background work); box keeps running
    expect(h.runner.isRunning("sess-a")).toBe(false);
  });

  it("passes non-box Agent calls through, rejects bad / duplicate box spawns", async () => {
    h.nextSpawns.push(
      { subagent_type: "general-purpose", prompt: "BOX: x" },
      { subagent_type: "canvas-box", prompt: "no box line" },
      BOX_SPAWN,
      BOX_SPAWN
    );
    await h.runner.submit("sess-b", "go");
    expect(h.hookResults[0]).toEqual({});
    expect(h.hookResults[1].hookSpecificOutput.permissionDecisionReason).toMatch(/FIRST line/);
    expect(h.hookResults[2].hookSpecificOutput.permissionDecisionReason).toMatch(/Not an error/);
    expect(h.hookResults[3].hookSpecificOutput.permissionDecisionReason).toMatch(/already has a running agent/);
    h.runner.close("sess-b");
  });

  it("Interrupt leaves the box agent running; each box turn's report wakes the main agent", async () => {
    h.nextSpawns.push(BOX_SPAWN);
    await h.runner.submit("sess-c", "spawn");
    h.runner.interrupt("sess-c");
    expect(h.runner.runningBoxes("sess-c")).toEqual(["research"]);

    h.releaseBox("5 facts about bridges");
    await tick(20);
    // the box stays alive between turns (no end); its report reached main
    expect(h.boxCalls).toEqual(["bind:research"]);
    expect(h.runner.runningBoxes("sess-c")).toEqual(["research"]);
    expect(h.mainPrompts).toHaveLength(2);
    expect(h.mainPrompts[1]).toContain('[Box agent "research" completed (box 420x300)]');
    expect(h.mainPrompts[1]).toContain("5 facts about bridges");

    // stopping it ends the box, with no further wakeup
    expect(h.runner.stopBox("sess-c", "research")).toBe(true);
    await h.runner.settleBoxes("sess-c");
    await tick(20);
    expect(h.boxCalls).toEqual(["bind:research", "end:research:stopped"]);
    expect(h.mainPrompts).toHaveLength(2);
  });

  it("box input steers a running box turn and starts the next turn of an idle box", async () => {
    h.nextSpawns.push(BOX_SPAWN);
    await h.runner.submit("sess-e", "spawn");
    expect(h.runner.sendToBox("sess-e", "research", "[Slide Action: early]")).toBe("steered");
    h.releaseBox("first report");
    await tick(30);
    expect(h.boxPrompts).toEqual(["BOX: research\nfind facts", "[Slide Action: early]"]);

    expect(h.runner.sendToBox("sess-e", "research", "[Slide Action: again]")).toBe("turn");
    await tick(30);
    expect(h.boxPrompts[2]).toBe("[Slide Action: again]");
    expect(h.mainPrompts.some((p) => p.includes("echo: [Slide Action: again]"))).toBe(true);
    expect(h.runner.sendToBox("sess-e", "nope", "x")).toBe("ended");
    h.runner.close("sess-e");
  });

  it("re-spawning an idle box replaces its agent (the box stays bound)", async () => {
    h.nextSpawns.push(BOX_SPAWN);
    await h.runner.submit("sess-f", "spawn");
    h.releaseBox("done");
    await tick(20);
    h.nextSpawns.push(BOX_SPAWN);
    await h.runner.submit("sess-f", "spawn again");
    await tick(20);
    const last = h.hookResults.at(-1).hookSpecificOutput.permissionDecisionReason;
    expect(last).toMatch(/Not an error/);
    expect(h.boxCalls).toEqual(["bind:research", "bind:research"]);
    expect(h.runner.runningBoxes("sess-f")).toEqual(["research"]);
    h.runner.close("sess-f");
  });

  it("⛔ close aborts box queries: box ends stopped, no wakeup", async () => {
    h.nextSpawns.push(BOX_SPAWN);
    await h.runner.submit("sess-d", "spawn");
    h.runner.close("sess-d");
    await h.runner.settleBoxes("sess-d");
    await tick(20);
    expect(h.boxCalls).toEqual(["bind:research", "end:research:stopped"]);
    expect(h.runner.runningBoxes("sess-d")).toEqual([]);
    expect(h.mainPrompts).toHaveLength(1);
  });

  it("■ stopBox aborts only that box: ends stopped, no wakeup, others keep running", async () => {
    h.nextSpawns.push(BOX_SPAWN, { ...BOX_SPAWN, prompt: "BOX: other\nmore" });
    await h.runner.submit("sess-sb", "spawn two");
    expect(h.runner.runningBoxes("sess-sb").sort()).toEqual(["other", "research"]);
    expect(h.runner.stopBox("sess-sb", "research")).toBe(true);
    await tick(20);
    expect(h.boxCalls).toContain("end:research:stopped");
    expect(h.runner.runningBoxes("sess-sb")).toEqual(["other"]);
    expect(h.mainPrompts).toHaveLength(1);
    expect(h.runner.stopBox("sess-sb", "research")).toBe(false);
    h.runner.close("sess-sb");
  });

  it("box prompt carries the concrete box name", async () => {
    const p = buildBoxAgentPrompt("research", "sess-d", CLASSIC);
    expect(p).toContain("canvas/sess-d/research/");
    expect(p).toContain('run_js({ code, box: "research" })');
    expect(p).not.toContain("NAME");
  });
});

describe("PermissionBroker box scope (⏸ keeps box approvals)", () => {
  it("rejectAllForSession(main) skips box agents' approval cards; all rejects them", async () => {
    const perms = createTestPermissionStore(path.join(tempDir("wa-boxperm-"), "permissions.json"));
    const requests: any[] = [];
    const broker = new PermissionBroker({ store: perms, emitRequest: (_s, p) => requests.push(p), emitResolved: () => {} });
    const eff = perms.resolveEffective("s1");
    const mainAsk = broker.createCanUseTool("s1", eff)("Bash", { command: "x" });
    const boxAsk = broker.createCanUseTool("s1", eff, "research")("Bash", { command: "y" });
    await tick();
    expect(requests.map((r) => r.box)).toEqual([undefined, "research"]);
    expect(broker.rejectAllForSession("s1", "interrupted", "main")).toBe(1);
    expect(await mainAsk).toMatchObject({ behavior: "deny" });
    expect(broker.rejectAllForSession("s1")).toBe(1);
    expect(await boxAsk).toMatchObject({ behavior: "deny" });
  });

  it("rejectAllForSession({ box }) rejects only that box agent's approvals", async () => {
    const perms = createTestPermissionStore(path.join(tempDir("wa-boxperm2-"), "permissions.json"));
    const broker = new PermissionBroker({ store: perms, emitRequest: () => {}, emitResolved: () => {} });
    const eff = perms.resolveEffective("s2");
    void broker.createCanUseTool("s2", eff)("Bash", { command: "m" });
    const aAsk = broker.createCanUseTool("s2", eff, "a")("Bash", { command: "a" });
    void broker.createCanUseTool("s2", eff, "b")("Bash", { command: "b" });
    await tick();
    expect(broker.rejectAllForSession("s2", "interrupted", { box: "a" })).toBe(1);
    expect(await aAsk).toMatchObject({ behavior: "deny" });
    expect(broker.listPending("s2")).toHaveLength(2);
    broker.rejectAllForSession("s2");
  });
});
