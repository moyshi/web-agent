/**
 * Tests: saved canvas state (state.json + canvas.setState / useCanvasState)
 *
 *  - state file: read / merge (null removes) / validation / host-write echo
 *  - entry tree: root.state from state.json; a broken file rejects the save;
 *    state.json is not a sibling asset
 *  - watcher: the host's own write does NOT reload; a hand edit does
 *  - engine.setCanvasState: merges, writes, keeps last-good in step, sends
 *    nothing back (the one page that called it already shows it)
 *  - iframe document: initial state inlined safely; useCanvasState global
 *  - runtime.js: setState updates at once, posts ONE patch per tick
 *  - tree reducer APPLY_STATE keeps the revision; channel coalesces box.state
 */

import fs from "fs";
import os from "os";
import path from "path";
import vm from "vm";
import { describe, it, expect, afterEach } from "vitest";
import {
  STATE_FILE,
  isHostStateWrite,
  isStateTempFile,
  mergeStatePatch,
  parseStatePatch,
  readCanvasStateFile,
  writeCanvasStateFile,
} from "@/agent/canvas-state-file";
import { SessionCanvasWatcher, buildCanvasEntryTree } from "@/agent/canvas-watcher";
import { SessionStore } from "@/agent/session-store";
import { createTestPermissionStore } from "@/agent/permission-store";
import { AgentSdkRunner } from "@/agent/sdk-runner";
import { PermissionBroker } from "@/agent/permission-broker";
import { Engine } from "@/agent/engine";
import { getSessionReplayBuffer } from "@/transport/replay-buffer";
import { buildIframeDocument } from "@/renderer/iframe-document";
import { treeReducer, initialTreeState, shownTree } from "@/renderer/tree-reducer";
import { CanvasMessageQueue } from "@/renderer/canvas-channel";
import { PROTOCOL_VERSION } from "@/protocol";
import type { ComponentTree, ServerEvent } from "@/protocol";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function tempDir(prefix = "wa-state-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function canvasDir(ws: string, sessionDir: string, agentDir = "main"): string {
  const dir = path.join(ws, ".claude", "web-agent", "canvas", sessionDir, agentDir);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// ------------------------------------------------------------ state file

describe("canvas state file", () => {
  it("missing or empty file = empty state; invalid JSON / non-object are errors", () => {
    const dir = tempDir();
    expect(readCanvasStateFile(dir)).toEqual({ ok: true, state: {} });
    fs.writeFileSync(path.join(dir, STATE_FILE), "  ");
    expect(readCanvasStateFile(dir)).toEqual({ ok: true, state: {} });
    fs.writeFileSync(path.join(dir, STATE_FILE), "{ nope");
    expect(readCanvasStateFile(dir)).toMatchObject({ ok: false, error: expect.stringMatching(/invalid JSON/) });
    fs.writeFileSync(path.join(dir, STATE_FILE), "[1,2]");
    expect(readCanvasStateFile(dir)).toMatchObject({ ok: false, error: expect.stringMatching(/JSON object/) });
  });

  it("merge: shallow, null/undefined removes a key, inputs untouched", () => {
    const base = { a: 1, b: { x: 1 }, c: "keep" };
    const next = mergeStatePatch(base, { a: 2, b: null, d: [1] });
    expect(next).toEqual({ a: 2, c: "keep", d: [1] });
    expect(base).toEqual({ a: 1, b: { x: 1 }, c: "keep" });
    expect(parseStatePatch([1])).toMatchObject({ ok: false });
    expect(parseStatePatch("x")).toMatchObject({ ok: false });
    expect(parseStatePatch({ a: 1 })).toEqual({ ok: true, patch: { a: 1 } });
  });

  it("a host write is recognised by content; a later hand edit is not", () => {
    const dir = tempDir();
    writeCanvasStateFile(dir, { visitors: 1250 });
    const file = path.join(dir, STATE_FILE);
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({ visitors: 1250 });
    expect(isHostStateWrite(file)).toBe(true);
    expect(fs.readdirSync(dir).filter(isStateTempFile)).toEqual([]);
    fs.writeFileSync(file, JSON.stringify({ visitors: 9 }));
    expect(isHostStateWrite(file)).toBe(false);
  });

  it("refuses a state over the size cap", () => {
    const dir = tempDir();
    expect(() => writeCanvasStateFile(dir, { big: "x".repeat(300 * 1024) })).toThrow(/larger than/);
  });
});

// ------------------------------------------------------------ entry tree

describe("entry tree carries state.json", () => {
  it("root.state from state.json; state.json is not an asset; broken file rejects", () => {
    const ws = tempDir("wa-state-ws-");
    const dir = canvasDir(ws, "s1");
    fs.writeFileSync(path.join(dir, "main.html"), "<div id='slide-root'>hi</div>");

    const empty = buildCanvasEntryTree(ws, "s1", "main", 1);
    expect(empty.ok && empty.tree.root.state).toBeUndefined();

    fs.writeFileSync(path.join(dir, STATE_FILE), JSON.stringify({ count: 3 }));
    const withState = buildCanvasEntryTree(ws, "s1", "main", 2);
    expect(withState.ok).toBe(true);
    if (withState.ok) {
      expect(withState.tree.root.state).toEqual({ count: 3 });
      expect(Object.keys(withState.tree.assets ?? {})).not.toContain(STATE_FILE);
    }

    fs.writeFileSync(path.join(dir, STATE_FILE), "{ broken");
    const broken = buildCanvasEntryTree(ws, "s1", "main", 3);
    expect(broken).toMatchObject({ ok: false, error: expect.stringMatching(/state\.json: invalid JSON/) });
  });
});

describe("watcher and state.json (real chokidar)", () => {
  const watchers: SessionCanvasWatcher[] = [];
  afterEach(() => {
    for (const w of watchers.splice(0)) w.stop();
  });

  it("the host's own write does not reload; a hand edit does", async () => {
    const ws = tempDir("wa-state-ws-");
    const dir = canvasDir(ws, "s1");
    fs.writeFileSync(path.join(dir, "main.html"), "<div id='slide-root'>hi</div>");
    const trees: ComponentTree[] = [];
    const watcher = new SessionCanvasWatcher(ws, {
      nextRevision: () => trees.length + 1,
      onTree: (_s, _d, tree) => trees.push(tree),
      onInvalid: () => {},
    });
    watcher.start();
    watchers.push(watcher);
    await watcher.whenReady();

    writeCanvasStateFile(dir, { count: 1 });
    await sleep(500);
    expect(trees).toHaveLength(0);

    fs.writeFileSync(path.join(dir, STATE_FILE), JSON.stringify({ count: 2 }));
    const deadline = Date.now() + 3000;
    while (trees.length === 0 && Date.now() < deadline) await sleep(25);
    expect(trees.length).toBeGreaterThanOrEqual(1);
    expect(trees[trees.length - 1].root.state).toEqual({ count: 2 });
  });

  it("the turn-end flush after a host state write (task list) does not reload; a hand edit still does", async () => {
    const ws = tempDir("wa-state-ws-");
    const dir = canvasDir(ws, "s1");
    const trees: ComponentTree[] = [];
    const watcher = new SessionCanvasWatcher(ws, {
      nextRevision: () => trees.length + 1,
      onTree: (_s, _d, tree) => trees.push(tree),
      onInvalid: () => {},
    });
    watcher.start();
    watchers.push(watcher);
    const inputAt = Date.now() - 1000; // the turn's input, before its save
    fs.writeFileSync(path.join(dir, "main.html"), "<div id='slide-root'>hi</div>");
    watcher.processAgentDir("s1", "main"); // the agent's save
    expect(trees).toHaveLength(1);

    // The host mirrors the agent's task list, then the Stop hook flushes.
    writeCanvasStateFile(dir, { tasks: [{ content: "a", status: "completed" }] });
    await sleep(400);
    watcher.flush("s1", "main", inputAt);
    expect(trees).toHaveLength(1);

    // A hand edit of state.json is a change (the page does not have it).
    fs.writeFileSync(path.join(dir, STATE_FILE), JSON.stringify({ count: 9 }));
    watcher.flush("s1", "main", inputAt);
    expect(trees).toHaveLength(2);
    expect(trees[1].root.state).toEqual({ count: 9 });
  });
});

// ------------------------------------------------------------ engine

function engineHarness(workspace: string) {
  const store = new SessionStore();
  const perms = createTestPermissionStore(path.join(tempDir("wa-state-perm-"), "permissions.json"));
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
  const sid = `sess-state-${Math.random().toString(36).slice(2)}`;
  store.registerSession(sid, { workspacePath: workspace });
  return { engine, sid };
}

describe("engine.setCanvasState", () => {
  it("merges into state.json, sends no event, and a rebuild starts from it", () => {
    const ws = tempDir("wa-state-ws-");
    const { engine, sid } = engineHarness(ws);
    const events: ServerEvent[] = [];
    engine.subscribe(sid, (e) => events.push(e));

    expect(engine.setCanvasState(sid, "main", { a: 1, b: 2 })).toEqual({ ok: true, state: { a: 1, b: 2 } });
    expect(engine.setCanvasState(sid, "main", { b: null })).toEqual({ ok: true, state: { a: 1 } });

    // One live page per session: the page that called it already shows it.
    expect(events).toEqual([]);
    expect(getSessionReplayBuffer(sid).getEventsSince("") ?? []).toEqual([]);

    // A rebuild (bootstrap / refresh / restart) reads the file.
    const dir = canvasDir(ws, sid);
    fs.writeFileSync(path.join(dir, "main.html"), "<div id='slide-root'>x</div>");
    const boot = engine.createBootstrapEnvelope(sid);
    expect(boot.payload.tree.root.state).toEqual({ a: 1 });
  });

  it("a re-bootstrap of an unchanged canvas keeps its revision (no iframe remount); a change bumps it", () => {
    const ws = tempDir("wa-state-ws-");
    const { engine, sid } = engineHarness(ws);
    const dir = canvasDir(ws, sid);
    fs.writeFileSync(path.join(dir, "main.html"), "<div id='slide-root'>x</div>");
    const r1 = engine.createBootstrapEnvelope(sid).payload.tree.revision;
    // The SSE reconnect mid-turn sends a second bootstrap: same canvas.
    expect(engine.createBootstrapEnvelope(sid).payload.tree.revision).toBe(r1);

    // A host state write (task list / setState) keeps last-good in step: still the same.
    engine.setAgentTasks(sid, "main", [{ content: "Write a.txt", status: "in_progress" }]);
    const same = engine.createBootstrapEnvelope(sid).payload.tree;
    expect(same.revision).toBe(r1);
    expect(same.root.state).toMatchObject({ tasks: [{ content: "Write a.txt", status: "in_progress" }] });

    // A hand edit of state.json the page never got, or a new slide: new revision (reload).
    fs.writeFileSync(path.join(dir, STATE_FILE), JSON.stringify({ n: 1 }));
    const r2 = engine.createBootstrapEnvelope(sid).payload.tree.revision;
    expect(r2).toBeGreaterThan(r1);
    fs.writeFileSync(path.join(dir, "main.html"), "<div id='slide-root'>y</div>");
    expect(engine.createBootstrapEnvelope(sid).payload.tree.revision).toBeGreaterThan(r2);
  });

  it("boxes get their own state.json; bad box names and broken files are errors", () => {
    const ws = tempDir("wa-state-ws-");
    const { engine, sid } = engineHarness(ws);
    expect(engine.setCanvasState(sid, "chart", { n: 1 })).toEqual({ ok: true, state: { n: 1 } });
    const boxDir = canvasDir(ws, sid, "chart");
    expect(JSON.parse(fs.readFileSync(path.join(boxDir, STATE_FILE), "utf8"))).toEqual({ n: 1 });

    expect(engine.setCanvasState(sid, "../x", { n: 1 })).toMatchObject({ ok: false });

    fs.writeFileSync(path.join(boxDir, STATE_FILE), "{ broken");
    expect(engine.setCanvasState(sid, "chart", { n: 2 })).toMatchObject({ ok: false, error: expect.stringMatching(/invalid JSON/) });
  });
});

// ------------------------------------------------------------ iframe document

describe("iframe document state bootstrap", () => {
  it("inlines the initial state safely (no </script> break-out) in both modes", () => {
    const state = { note: "</script><script>alert(1)</script>", n: 2 };
    for (const doc of [
      buildIframeDocument({ html: "<p>x</p>", sessionId: "s", serverOrigin: "http://x", state }),
      buildIframeDocument({ mode: "tsx", compiled: "", sessionId: "s", serverOrigin: "http://x", state }),
    ]) {
      expect(doc).toContain("window.__canvasInitialState = ");
      expect(doc).not.toContain("</script><script>alert(1)");
      const m = doc.match(/window\.__canvasInitialState = (.*);/);
      expect(JSON.parse(m![1])).toEqual(state);
    }
    expect(buildIframeDocument({ html: "<p>x</p>" })).toContain("window.__canvasInitialState = {};");
  });

  it("tsx modules get useCanvasState as a global", () => {
    const doc = buildIframeDocument({ mode: "tsx", compiled: "", sessionId: "s", serverOrigin: "http://x" });
    expect(doc).toContain("var useCanvasState = window.useCanvasState;");
  });
});

// ------------------------------------------------------------ runtime.js

function loadRuntime(initialState: Record<string, unknown>) {
  const posted: any[] = [];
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
    console: { log() {}, info() {}, warn() {}, error() {}, debug() {} },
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
  return { canvas: sandbox.canvas, posted, message };
}

describe("runtime.js canvas state", () => {
  it("starts from the saved state; setState applies at once and posts one patch per tick", async () => {
    const { canvas, posted } = loadRuntime({ count: 1, gone: true });
    expect(canvas.state).toEqual({ count: 1, gone: true });
    const seen: unknown[] = [];
    canvas.subscribe((s: unknown) => seen.push(s));

    canvas.setState({ count: 2 });
    canvas.setState((s: any) => ({ count: s.count + 1, gone: undefined }));
    expect(canvas.state).toEqual({ count: 3 });
    expect(seen).toHaveLength(2);

    await sleep(0);
    const patches = posted.filter((m) => m.type === "canvas.state_patch");
    expect(patches).toHaveLength(1);
    expect(patches[0].patch).toEqual({ count: 3, gone: null });
    expect(() => canvas.setState([1])).toThrow(/expects an object/);
  });
});

// ------------------------------------------------------------ client state

describe("client: tree reducer + channel", () => {
  const tree: ComponentTree = {
    protocol: PROTOCOL_VERSION,
    revision: 4,
    root: { id: "n", kind: "html", html: "<p>x</p>" },
  };

  it("APPLY_STATE sets / clears root.state and keeps the revision (no remount)", () => {
    const shown = treeReducer(initialTreeState, {
      type: "APPLY_SNAPSHOT",
      eventId: "e1",
      payload: { tree, reason: "bootstrap" },
    });
    const withState = treeReducer(shown, { type: "APPLY_STATE", state: { a: 1 } });
    expect(shownTree(withState)?.revision).toBe(4);
    expect(shownTree(withState)?.root.state).toEqual({ a: 1 });
    const cleared = treeReducer(withState, { type: "APPLY_STATE", state: {} });
    expect(shownTree(cleared)?.root.state).toBeUndefined();
    expect(treeReducer(initialTreeState, { type: "APPLY_STATE", state: { a: 1 } })).toBe(initialTreeState);
  });

  it("buffers only the latest box.state while the page loads", () => {
    const q = new CanvasMessageQueue(() => {});
    q.post({ type: "box.state", boxes: [{ box: "a", revision: 1 }] });
    q.post({ type: "run_js", id: "r1" });
    q.post({ type: "box.state", boxes: [{ box: "a", revision: 2 }] });
    expect(q.pending()).toEqual([
      { type: "run_js", id: "r1" },
      { type: "box.state", boxes: [{ box: "a", revision: 2 }] },
    ]);
  });
});
