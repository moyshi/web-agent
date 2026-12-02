/**
 * Tests: live task list (state.json "tasks", host-owned).
 *
 *  - TaskTracker: TodoWrite replaces; TaskCreate (id from the result) /
 *    TaskUpdate / TaskList; in-query sub-agents ignored; seeded list
 *  - tasksStatePatch prunes taskNotes; withoutHostKeys drops "tasks"
 *  - engine.setAgentTasks: writes state.json (main + box), broadcasts
 *    canvas.host_state; setCanvasState drops a page-sent "tasks"
 *  - runner: a TodoWrite in the stream reaches setAgentTasks (main + box dir)
 *  - runtime.js: setState ignores "tasks" (warns); canvas.host_state applies;
 *    useTasks global in tsx modules
 *  - <TaskList /> renders status, activeForm and notes
 */

import fs from "fs";
import os from "os";
import path from "path";
import vm from "vm";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, it, expect } from "vitest";
import {
  TaskTracker,
  normalizeTodoWrite,
  parseTaskList,
  tasksStatePatch,
  withoutHostKeys,
  type TaskItem,
} from "@/agent/task-list";
import { STATE_FILE } from "@/agent/canvas-state-file";
import { SessionStore } from "@/agent/session-store";
import { createTestPermissionStore } from "@/agent/permission-store";
import { AgentSdkRunner, type SdkQueryFn } from "@/agent/sdk-runner";
import { withApiKey } from "./helpers/api-key-query";
import { PermissionBroker } from "@/agent/permission-broker";
import { Engine } from "@/agent/engine";
import { buildIframeDocument } from "@/renderer/iframe-document";
import { TaskList } from "@/components/ui/task-list";
import type { ServerEvent } from "@/protocol";

const tempDir = (prefix: string) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

const todoWrite = (todos: unknown[], parent: string | null = null) => ({
  type: "assistant",
  parent_tool_use_id: parent,
  message: { content: [{ type: "tool_use", id: `tu_${Math.random()}`, name: "TodoWrite", input: { todos } }] },
});

const toolUse = (id: string, name: string, input: unknown) => ({
  type: "assistant",
  parent_tool_use_id: null,
  message: { content: [{ type: "tool_use", id, name, input }] },
});

const toolResult = (id: string, content: unknown, toolUseResult?: unknown) => ({
  type: "user",
  parent_tool_use_id: null,
  tool_use_result: toolUseResult,
  message: { content: [{ type: "tool_result", tool_use_id: id, content }] },
});

// ------------------------------------------------------------ normaliser

describe("task list normaliser", () => {
  it("TodoWrite: content/status/activeForm; malformed items skipped; bad status → pending", () => {
    expect(
      normalizeTodoWrite({
        todos: [
          { content: "Read the export", status: "completed", activeForm: "Reading the export" },
          { content: "Compare", status: "in_progress", activeForm: "Comparing" },
          { content: "Draw", status: "weird" },
          { status: "pending" },
          "nope",
        ],
      })
    ).toEqual([
      { content: "Read the export", status: "completed", activeForm: "Reading the export" },
      { content: "Compare", status: "in_progress", activeForm: "Comparing" },
      { content: "Draw", status: "pending" },
    ]);
    expect(normalizeTodoWrite({})).toBeNull();
    expect(parseTaskList("x")).toEqual([]);
  });

  it("tracker: TodoWrite replaces the list; sub-agent and other tools ignored", () => {
    const t = new TaskTracker([{ content: "old", status: "pending" }]);
    expect(t.observe({ type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: {} }] } })).toBeNull();
    expect(t.observe(todoWrite([{ content: "sub", status: "pending" }], "toolu_parent"))).toBeNull();
    expect(t.observe(todoWrite([{ content: "A", status: "in_progress", activeForm: "Doing A" }]))).toEqual([
      { content: "A", status: "in_progress", activeForm: "Doing A" },
    ]);
  });

  it("tracker: TaskCreate (id from result) / TaskUpdate / deleted / TaskList", () => {
    const t = new TaskTracker();
    expect(t.observe(toolUse("c1", "TaskCreate", { subject: "Read", description: "d", activeForm: "Reading" }))).toBeNull();
    expect(t.observe(toolResult("c1", "Task #1 created successfully: Read", { task: { id: "1", subject: "Read" } }))).toEqual([
      { id: "1", content: "Read", status: "pending", activeForm: "Reading" },
    ]);
    // no structured result: the "#N" in the text
    t.observe(toolUse("c2", "TaskCreate", { subject: "Draw", description: "d" }));
    expect(t.observe(toolResult("c2", [{ type: "text", text: "Task #2 created successfully: Draw" }]))).toHaveLength(2);

    expect(t.observe(toolUse("u1", "TaskUpdate", { taskId: "1", status: "in_progress" }))).toEqual([
      { id: "1", content: "Read", status: "in_progress", activeForm: "Reading" },
      { id: "2", content: "Draw", status: "pending" },
    ]);
    expect(t.observe(toolUse("u2", "TaskUpdate", { taskId: "2", status: "deleted" }))).toEqual([
      { id: "1", content: "Read", status: "in_progress", activeForm: "Reading" },
    ]);

    t.observe(toolUse("l1", "TaskList", {}));
    expect(
      t.observe(
        toolResult("l1", "…", {
          tasks: [
            { id: "1", subject: "Read", status: "completed", blockedBy: [] },
            { id: "3", subject: "Ship", status: "pending", blockedBy: [] },
          ],
        })
      )
    ).toEqual([
      { id: "1", content: "Read", status: "completed", activeForm: "Reading" },
      { id: "3", content: "Ship", status: "pending" },
    ]);
  });

  it("tracker: an update of a task from an earlier query (seeded list) keeps its text", () => {
    const t = new TaskTracker([{ id: "7", content: "Draw", status: "pending" }]);
    expect(t.observe(toolUse("u", "TaskUpdate", { taskId: "7", status: "completed" }))).toEqual([
      { id: "7", content: "Draw", status: "completed" },
    ]);
  });

  it("notes of tasks no longer in the list are pruned; page patches lose 'tasks'", () => {
    const tasks: TaskItem[] = [
      { content: "Read", status: "completed" },
      { id: "2", content: "Draw", status: "pending" },
    ];
    expect(tasksStatePatch({ taskNotes: { Read: "4 regions", "2": "soon", Gone: "x" } }, tasks)).toEqual({
      tasks,
      taskNotes: { Read: "4 regions", "2": "soon" },
    });
    expect(tasksStatePatch({ taskNotes: { Gone: "x" } }, tasks)).toEqual({ tasks, taskNotes: null });
    expect(tasksStatePatch({ taskNotes: { Read: "ok" } }, tasks)).toEqual({ tasks });
    expect(withoutHostKeys({ tasks: [], taskNotes: { a: "b" }, n: 1 })).toEqual({
      patch: { taskNotes: { a: "b" }, n: 1 },
      dropped: ["tasks"],
    });
  });
});

// ------------------------------------------------------------ engine

function engineHarness(workspace: string) {
  const store = new SessionStore();
  const perms = createTestPermissionStore(path.join(tempDir("wa-tasks-perm-"), "permissions.json"));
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
  const sid = `sess-tasks-${Math.random().toString(36).slice(2)}`;
  store.registerSession(sid, { workspacePath: workspace });
  return { engine, sid };
}

const stateFile = (ws: string, sid: string, dir: string) =>
  path.join(ws, ".claude", "web-agent", "canvas", sid, dir, STATE_FILE);

describe("engine: host-owned tasks", () => {
  it("setAgentTasks writes state.json, prunes notes and broadcasts canvas.host_state", () => {
    const ws = tempDir("wa-tasks-ws-");
    const { engine, sid } = engineHarness(ws);
    const events: ServerEvent[] = [];
    engine.subscribe(sid, (e) => events.push(e));

    engine.setCanvasState(sid, "main", { n: 1, taskNotes: { A: "done fast", Old: "x" } });
    const tasks: TaskItem[] = [{ content: "A", status: "completed" }];
    engine.setAgentTasks(sid, "main", tasks);

    const saved = JSON.parse(fs.readFileSync(stateFile(ws, sid, "main"), "utf8"));
    expect(saved).toEqual({ n: 1, taskNotes: { A: "done fast" }, tasks });
    expect(engine.agentTasks(sid, "main")).toEqual(tasks);

    const host = events.filter((e) => e.type === "canvas.host_state");
    expect(host).toHaveLength(1);
    expect(host[0].payload).toEqual({ patch: { tasks, taskNotes: { A: "done fast" } }, state: saved });

    // a box agent's list goes to its own dir, tagged with the box
    engine.setAgentTasks(sid, "research", [{ content: "B", status: "pending" }]);
    expect(JSON.parse(fs.readFileSync(stateFile(ws, sid, "research"), "utf8"))).toEqual({
      tasks: [{ content: "B", status: "pending" }],
    });
    const boxEvent = events.filter((e) => e.type === "canvas.host_state")[1];
    expect(boxEvent.payload).toMatchObject({ box: "research" });

    engine.setAgentTasks(sid, "../x", tasks); // ignored
    expect(events.filter((e) => e.type === "canvas.host_state")).toHaveLength(2);
  });

  it("setCanvasState drops a page-sent 'tasks' but keeps taskNotes", () => {
    const ws = tempDir("wa-tasks-ws-");
    const { engine, sid } = engineHarness(ws);
    engine.setAgentTasks(sid, "main", [{ content: "A", status: "pending" }]);
    const res = engine.setCanvasState(sid, "main", { tasks: [], taskNotes: { A: "hi" } });
    expect(res).toEqual({
      ok: true,
      state: { tasks: [{ content: "A", status: "pending" }], taskNotes: { A: "hi" } },
    });
  });
});

// ------------------------------------------------------------ runner

describe("runner mirrors the task list", () => {
  function runnerWith(messages: unknown[]) {
    const calls: { sid: string; dir: string; tasks: TaskItem[] }[] = [];
    const perms = createTestPermissionStore(path.join(tempDir("wa-tasks-perm-"), "permissions.json"));
    const runner = new AgentSdkRunner({
      events: { emitActivity: () => {}, setStatus: () => {} },
      canvasTools: {
        execute: async () => "{}",
        agentTasks: () => [],
        setAgentTasks: (sid, dir, tasks) => calls.push({ sid, dir, tasks }),
      },
      sessions: { getSession: () => ({ workspacePath: tempDir("wa-tasks-ws-"), started: false }) },
      store: perms,
      broker: new PermissionBroker({ store: perms, emitRequest: () => {}, emitResolved: () => {} }),
      queryFn: withApiKey(async function* () {
        for (const m of messages) yield m;
        yield { type: "result", subtype: "success" };
      } as SdkQueryFn),
    });
    return { runner, calls };
  }

  it("main query: a TodoWrite reaches setAgentTasks for 'main'", async () => {
    const { runner, calls } = runnerWith([todoWrite([{ content: "A", status: "in_progress", activeForm: "Doing A" }])]);
    await runner.submit("11111111-2222-3333-4444-555555555555", "go");
    expect(calls).toEqual([
      {
        sid: "11111111-2222-3333-4444-555555555555",
        dir: "main",
        tasks: [{ content: "A", status: "in_progress", activeForm: "Doing A" }],
      },
    ]);
  });
});

// ------------------------------------------------------------ runtime.js

function loadRuntime(initialState: Record<string, unknown>) {
  const posted: any[] = [];
  const warnings: string[] = [];
  const listeners: Record<string, Function[]> = {};
  const parent = { postMessage: (m: unknown) => posted.push(m) };
  const sandbox: any = {
    __sessionId: "s",
    __canvasInitialState: initialState,
    parent,
    addEventListener: (t: string, f: Function) => (listeners[t] ||= []).push(f),
    location: { origin: "http://x" },
    document: {
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: () => {},
      body: {},
      documentElement: {},
      readyState: "complete",
    },
    console: { log() {}, info() {}, warn: (m: string) => warnings.push(m), error() {}, debug() {} },
    setTimeout,
    clearTimeout,
    Promise,
    MutationObserver: class {
      observe() {}
    },
    ResizeObserver: class {
      observe() {}
    },
    requestAnimationFrame: (f: Function) => setTimeout(f, 0),
  };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  const src = fs.readFileSync(path.join(process.cwd(), "public", "canvas", "runtime.js"), "utf8");
  vm.runInContext(src, vm.createContext(sandbox));
  const message = (data: unknown) => (listeners.message || []).forEach((f) => f({ data, source: parent }));
  return { win: sandbox, canvas: sandbox.canvas, posted, warnings, message };
}

describe("runtime.js: tasks are read-only, host writes apply live", () => {
  it("setState ignores 'tasks' (with a warning); canvas.host_state applies without posting", async () => {
    const tasks = [{ content: "A", status: "pending" }];
    const { canvas, posted, warnings, message, win } = loadRuntime({ tasks });
    canvas.setState({ tasks: [], taskNotes: { A: "note" } });
    expect(canvas.state).toEqual({ tasks, taskNotes: { A: "note" } });
    expect(warnings.some((w) => /read-only/.test(w))).toBe(true);
    canvas.setState({ tasks: [] });
    await new Promise((r) => setTimeout(r, 0));
    const patches = posted.filter((m) => m.type === "canvas.state_patch");
    expect(patches).toEqual([{ type: "canvas.state_patch", patch: { taskNotes: { A: "note" } } }]);

    const seen: unknown[] = [];
    canvas.subscribe((s: unknown) => seen.push(s));
    const next = [{ content: "A", status: "completed" }];
    message({ type: "canvas.host_state", patch: { tasks: next, taskNotes: null } });
    expect(canvas.state).toEqual({ tasks: next });
    expect(seen).toHaveLength(1);
    expect(posted.filter((m) => m.type === "canvas.state_patch")).toHaveLength(1);
    expect(typeof win.useTasks).toBe("function");
  });

  it("tsx modules get useTasks as a global", () => {
    const doc = buildIframeDocument({ mode: "tsx", compiled: "", sessionId: "s", serverOrigin: "http://x" });
    expect(doc).toContain("var useTasks = window.useTasks;");
  });
});

// ------------------------------------------------------------ <TaskList />

describe("<TaskList />", () => {
  it("renders status, activeForm for the current task and notes by content or id", () => {
    const html = renderToStaticMarkup(
      React.createElement(TaskList, {
        className: "mine",
        tasks: [
          { content: "Read the sales export", status: "completed" },
          { id: "2", content: "Compare", status: "in_progress", activeForm: "Comparing with last year" },
          { content: "Draw the report", status: "pending" },
        ],
        notes: { "Read the sales export": "4 regions, 12 months", "2": "+18%" },
      })
    );
    expect(html).toContain('class="task-list flex flex-col gap-2 mine"');
    expect(html).toContain('data-status="completed"');
    expect(html).toContain('data-status="in_progress"');
    expect(html).toContain('data-status="pending"');
    expect(html).toContain("Comparing with last year");
    expect(html).not.toContain(">Compare<");
    expect(html).toContain("4 regions, 12 months");
    expect(html).toContain("+18%");
    expect(html).toContain("animate-spin");
  });

  it("empty list renders the empty prop (default nothing)", () => {
    expect(renderToStaticMarkup(React.createElement(TaskList, { tasks: [] }))).toBe("");
    expect(renderToStaticMarkup(React.createElement(TaskList, { tasks: [], empty: "No steps yet" }))).toBe("No steps yet");
  });
});
