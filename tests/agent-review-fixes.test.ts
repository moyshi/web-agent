/**
 * Tests: bugs found in the src/agent review.
 *
 *  - deleting a session with a live box agent: the aborted box query ends
 *    after the record is gone â€” its endBox must not throw (unhandled
 *    rejection) and the runner forgets the session's box map
 *  - deleteSession forgets the session's in-memory state
 *  - watcher flush (Stop hook) does not reload for the host's own state.json write
 *  - EventHub: a second unsubscribe call never drops a newer subscriber
 *  - SessionStore never reads a sidecar outside its dir (traversal ids)
 */

import fs from "fs";
import os from "os";
import path from "path";
import { describe, it, expect, vi } from "vitest";
import { Engine } from "@/agent/engine";
import { SessionStore } from "@/agent/session-store";
import { AgentSdkRunner, type SdkQueryFn } from "@/agent/sdk-runner";
import { PermissionBroker } from "@/agent/permission-broker";
import { createTestPermissionStore } from "@/agent/permission-store";
import { defaultCanvasWatcherManager, SessionCanvasWatcher } from "@/agent/canvas-watcher";
import { writeCanvasStateFile } from "@/agent/canvas-state-file";
import { EventHub } from "@/agent/event-hub";
import { withApiKey } from "./helpers/api-key-query";
import type { ComponentTree, ServerEvent } from "@/protocol";

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const BOX_SPAWN = { subagent_type: "canvas-box", run_in_background: true, prompt: "BOX: notes\nwrite notes" };

function engineWithBoxRunner() {
  const workspace = tempDir("wa-review-ws-");
  const store = new SessionStore(tempDir("wa-review-sc-"));
  const perms = createTestPermissionStore(path.join(tempDir("wa-review-p-"), "p.json"));
  let engine!: Engine;
  const queryFn: SdkQueryFn = (params) => {
    const options = params.options as any;
    return (async function* () {
      if (options.persistSession === false) {
        // A box agent: runs until it is aborted.
        await new Promise<void>((resolve) => options.abortController.signal.addEventListener("abort", () => resolve()));
        throw new Error("aborted");
      }
      await options.hooks.PreToolUse[0].hooks[0]({ tool_name: "Agent", tool_input: BOX_SPAWN });
      yield { type: "result", subtype: "success" };
    })();
  };
  const runner = new AgentSdkRunner({
    events: {
      emitActivity: (id, p) => engine.emitActivity(id, p),
      setStatus: (id, s, m, model) => engine.setStatus(id, s, m, model),
      bindBox: (id, box) => engine.bindBox(id, box),
      endBox: (id, box, st) => engine.endBox(id, box, st),
    },
    canvasTools: canvasToolsOf(() => engine),
    sessions: { getSession: (id) => engine.getSession(id) },
    store: perms,
    broker: new PermissionBroker({ store: perms, emitRequest: () => {}, emitResolved: () => {} }),
    queryFn: withApiKey(queryFn),
  });
  engine = new Engine(store, perms, runner);
  return { engine, runner, store, perms, workspace };
}

/** CanvasToolPort delegating to the engine built after the runner. */
function canvasToolsOf(get: () => Engine) {
  return {
    execute: (sid: string, tool: string, args: Record<string, unknown>, caller?: string) =>
      get().execute(sid, tool, args, caller),
    markCanvasInput: (sid: string, dir: string) => get().markCanvasInput(sid, dir),
  };
}

describe("deleteSession with a live box agent", () => {
  it("the aborted box query ends quietly after the record is gone", async () => {
    const { engine, runner, store, perms, workspace } = engineWithBoxRunner();
    const sid = "sess-review-del";
    store.registerSession(sid, { workspacePath: workspace, started: true });
    try {
      await engine.submitUserInput(sid, "spawn a box");
      expect(runner.runningBoxes(sid)).toEqual(["notes"]);
      perms.setSessionOverride(sid, { mode: "plan" });
      engine.setCanvasViewport(sid, { width: 800, height: 600 });

      vi.spyOn(runner, "deleteSessionById").mockResolvedValue();
      await engine.deleteSession(sid);

      // Before the fix: endBox â†’ requireSession threw NotFoundError here
      // (an unhandled rejection of the box run in production).
      await expect(runner.settleBoxes(sid)).resolves.toBeUndefined();
      expect(runner.runningBoxes(sid)).toEqual([]);
      expect((runner as any).boxRuns.has(sid)).toBe(false);

      // Its in-memory state is gone too.
      expect(engine.listBoxes(sid)).toEqual([]);
      expect(engine.getCanvasViewport(sid)).toBeUndefined();
      expect(perms.getSessionOverride(sid)).toBeUndefined();
      expect((engine as any).activityLog.list(sid)).toEqual([]);
    } finally {
      defaultCanvasWatcherManager.stop(workspace);
    }
  });

  it("bindBox / endBox for an unknown session are dropped, not thrown", () => {
    const { engine } = engineWithBoxRunner();
    expect(() => engine.bindBox("sess-nobody", "a")).not.toThrow();
    expect(() => engine.endBox("sess-nobody", "a", "stopped")).not.toThrow();
  });
});

describe("watcher flush and host state writes", () => {
  it("a pending host state.json write does not re-emit the tree on flush", () => {
    const ws = tempDir("wa-review-flush-");
    const dir = path.join(ws, ".claude", "web-agent", "canvas", "s1", "main");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "main.html"), "<div id='slide-root'>hi</div>");
    const trees: ComponentTree[] = [];
    const watcher = new SessionCanvasWatcher(ws, {
      nextRevision: () => trees.length + 1,
      onTree: (_s, _d, tree) => trees.push(tree),
      onInvalid: () => {},
    });
    watcher.processAgentDir("s1", "main");
    expect(trees).toHaveLength(1);

    writeCanvasStateFile(dir, { count: 1 });
    // The fs event of that write, still inside its debounce:
    (watcher as any).onFsEvent(path.join("s1", "main", "state.json"));
    watcher.flush("s1", "main");
    expect(trees).toHaveLength(1);
    watcher.stop();
  });
});

describe("EventHub unsubscribe", () => {
  it("a repeated unsubscribe never drops a newer subscriber of the session", () => {
    const hub = new EventHub();
    const seen: string[] = [];
    const offA = hub.subscribe("s", () => seen.push("a"));
    offA();
    hub.subscribe("s", () => seen.push("b"));
    offA();
    expect(hub.subscriberCount("s")).toBe(1);
    hub.publishTransient("s", {} as ServerEvent);
    expect(seen).toEqual(["b"]);
  });
});

describe("Engine.openSession", () => {
  it("an SDK error surfaces instead of reading as 'Unknown session'; a non-UUID never reaches the SDK", async () => {
    const { engine, runner } = engineWithBoxRunner();
    const info = vi.spyOn(runner, "sessionInfo").mockRejectedValue(new Error("EACCES: transcript unreadable"));
    await expect(engine.openSession("deadbeef-0000-4000-8000-00000000abcd")).rejects.toThrow(/EACCES/);
    info.mockClear();
    await expect(engine.openSession("not-a-uuid")).rejects.toThrow(/Unknown session/);
    expect(info).not.toHaveBeenCalled();
  });
});

describe("SessionStore sidecar lookups", () => {
  it("never reads a sidecar outside its dir", () => {
    const root = tempDir("wa-review-trav-");
    const dir = path.join(root, "sessions");
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(root, "evil.json"), JSON.stringify({ sessionId: "evil", workspacePath: root }));
    const store = new SessionStore(dir);
    expect(store.findSession("../evil")).toBeUndefined();
    expect(store.findSession("..\\evil")).toBeUndefined();
    expect(store.findRecord("../evil")).toBeUndefined();
    expect(() => store.requireSession("../evil")).toThrow(/Unknown session/);
  });
});
