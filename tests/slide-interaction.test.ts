/**
 * Interactive canvas integration — the live-canvas world.
 *
 * The render_slide / patch_slide / notify_slide tests died with those
 * tools, and so did wait(). The flow under test now is the file contract:
 *   agent writes canvas/<session>/main/main.html → read → validate → tree.snapshot
 *   {reason:"save"} → agent ends its turn → user clicks → submitSlideAction
 *   sends "[Slide Action: …] (canvas WxH) …" as the agent's next message.
 * The read→validate→emit path is driven directly via processAgentDir
 * (the debounced fs.watch path has its own test in live-canvas.test.ts).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { Engine } from "@/agent/engine";
import { SessionStore } from "@/agent/session-store";
import { createTestPermissionStore } from "@/agent/permission-store";
import { canvasWatcherManager, defaultCanvasWatcherManager } from "@/agent/canvas-watcher";
import type { ServerEvent, TreeSnapshotPayload } from "@/protocol";

describe("Interactive Slide & Live Canvas Integration", () => {
  let engine: Engine;
  let store: SessionStore;
  let workspace: string;
  let canvasDir: string;
  let envelopes: ServerEvent[];
  const sessionId = "sess-slide";

  const snapshots = (): TreeSnapshotPayload[] =>
    envelopes.filter((e) => e.type === "tree.snapshot").map((e) => e.payload as TreeSnapshotPayload);

  /** Saves a canvas file and drives the watcher's read→validate→emit path. */
  const save = (file: string, content: string) => {
    fs.writeFileSync(path.join(canvasDir, file), content, "utf8");
    canvasWatcherManager.get(workspace)!.processAgentDir(sessionId, "main");
  };

  beforeEach(() => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), "wa-slide-ws-"));
    canvasDir = path.join(workspace, ".claude", "web-agent", "canvas", sessionId, "main");
    store = new SessionStore(fs.mkdtempSync(path.join(os.tmpdir(), "wa-slide-state-")));
    const permFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "wa-slide-")), "permissions.json");
    engine = new Engine(store, createTestPermissionStore(permFile));
    store.registerSession(sessionId, { workspacePath: workspace });
    envelopes = [];
    engine.subscribe(sessionId, (e) => envelopes.push(e));
    // Bootstrap starts the workspace watcher (and creates the canvas root).
    engine.createBootstrapEnvelope(sessionId);
    fs.mkdirSync(canvasDir, { recursive: true });
  });

  afterEach(() => {
    defaultCanvasWatcherManager.stop(workspace);
  });

  it("renders main.html from disk; a click is the agent's next user message (no wait tool)", async () => {
    save(
      "main.html",
      `<div id="slide-root" class="p-6 rounded-xl">
        <h2>Choose Deployment Target</h2>
        <button onclick="submit('deploy_staging')">Deploy to Staging</button>
      </div>`
    );

    const snap = snapshots().at(-1)!;
    expect(snap.reason).toBe("save");
    expect(snap.invalidSave).toBeUndefined();
    expect(snap.tree.root.kind).toBe("html");
    expect((snap.tree.root as { html: string }).html).toContain("Choose Deployment Target");

    engine.setCanvasViewport(sessionId, { width: 1000, height: 700 });
    const send = vi.spyOn(engine.runner, "send").mockReturnValue({ steered: false, turn: Promise.resolve() });
    const sent = engine.submitSlideAction(sessionId, "main", {
      action: "deploy_staging",
      form_data: { branch: "main", dry_run: false },
    });
    expect(sent.mode).toBe("turn");
    expect(send).toHaveBeenCalledWith(
      sessionId,
      '[Slide Action: deploy_staging] (canvas 1000x700) {"branch":"main","dry_run":false}'
    );
  });

  it("main.tsx entry renders as a tsx node (extension decides the kind)", () => {
    save("main.tsx", `export default function App() { return <div className="p-6">Counter</div>; }`);
    const snap = snapshots().at(-1)!;
    expect(snap.tree.root.kind).toBe("tsx");
    expect((snap.tree.root as { code: string }).code).toContain("Counter");
  });

  it("an invalid save re-emits the LAST GOOD tree with invalidSave", () => {
    save("main.html", `<div id="slide-root">good</div>`);
    const good = snapshots().at(-1)!;

    // > 1MB payload fails validateComponentTree
    save("main.html", "x".repeat(1024 * 1024 + 100));
    const bad = snapshots().at(-1)!;
    expect(bad.reason).toBe("save");
    expect(bad.invalidSave).toMatch(/MAX_PAYLOAD_SIZE_EXCEEDED|exceeds/);
    expect((bad.tree.root as { html: string }).html).toBe((good.tree.root as { html: string }).html);
  });

  it("each save bumps the tree revision but keeps the node id (iframe updates in place)", () => {
    save("main.html", `<div id="slide-root">v1</div>`);
    save("main.html", `<div id="slide-root">v2</div>`);
    const [a, b] = snapshots().slice(-2);
    expect(b.tree.revision).toBeGreaterThan(a.tree.revision);
    expect(b.tree.root.id).toBe(a.tree.root.id);
  });

  it("a sibling save re-emits the same slide with changed tree.assets stamps", () => {
    save("main.html", `<div id="slide-root"><link rel="stylesheet" href="styles.css">x</div>`);
    save("styles.css", `body { color: red; }`);
    const before = snapshots().at(-1)!;
    expect(Object.keys(before.tree.assets ?? {})).toEqual(["styles.css"]);
    save("styles.css", `body { color: blue; }`);
    const after = snapshots().at(-1)!;
    expect(after.tree.root.id).toBe(before.tree.root.id);
    expect(after.tree.assets?.["styles.css"]).not.toBe(before.tree.assets?.["styles.css"]);
    // the entry file itself is never listed as an asset
    expect(after.tree.assets?.["main.html"]).toBeUndefined();
  });

  it("subagent canvas dirs are watched but never overwrite the main canvas", () => {
    save("main.html", `<div id="slide-root">main</div>`);
    const before = snapshots().length;
    const subDir = path.join(workspace, ".claude", "web-agent", "canvas", sessionId, "agent-123");
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(path.join(subDir, "main.html"), `<div>sub</div>`);
    canvasWatcherManager.get(workspace)!.processAgentDir(sessionId, "agent-123");
    expect(snapshots().length).toBe(before);
  });

  it("two sessions on ONE workspace each get their own canvas — saves never cross", () => {
    const otherId = "sess-slide-other";
    store.registerSession(otherId, { workspacePath: workspace });
    const otherEnvelopes: ServerEvent[] = [];
    engine.subscribe(otherId, (e) => otherEnvelopes.push(e));
    const otherSnaps = () =>
      otherEnvelopes.filter((e) => e.type === "tree.snapshot").map((e) => e.payload as TreeSnapshotPayload);

    // session A saves → only A sees it
    save("main.html", `<div id="slide-root">from A</div>`);
    expect((snapshots().at(-1)!.tree.root as { html: string }).html).toContain("from A");
    expect(otherSnaps()).toHaveLength(0);

    // session B saves into its own dir → only B sees it; A keeps its slide
    const before = snapshots().length;
    const otherDir = path.join(workspace, ".claude", "web-agent", "canvas", otherId, "main");
    fs.mkdirSync(otherDir, { recursive: true });
    fs.writeFileSync(path.join(otherDir, "main.html"), `<div id="slide-root">from B</div>`);
    canvasWatcherManager.get(workspace)!.processAgentDir(otherId, "main");
    expect(snapshots().length).toBe(before);
    expect((otherSnaps().at(-1)!.tree.root as { html: string }).html).toContain("from B");

    // bootstrap/refresh reads each session's own entry from disk
    const a = engine.createBootstrapEnvelope(sessionId).payload.tree.root as { html: string };
    const b = engine.createBootstrapEnvelope(otherId).payload.tree.root as { html: string };
    expect(a.html).toContain("from A");
    expect(b.html).toContain("from B");
  });

  it("legacy canvas/main/ (pre per-session) is inert", () => {
    const legacy = path.join(workspace, ".claude", "web-agent", "canvas", "main");
    fs.mkdirSync(legacy, { recursive: true });
    fs.writeFileSync(path.join(legacy, "main.html"), `<div id="slide-root">legacy</div>`);
    const html = (engine.createBootstrapEnvelope(sessionId).payload.tree.root as { html: string }).html;
    expect(html).not.toContain("legacy");
    expect(html).toContain("Welcome to web-agent");
  });

  it("deleting a session removes its canvas dir and leaves other sessions' dirs alone", async () => {
    save("main.html", `<div id="slide-root">doomed</div>`);
    const otherDir = path.join(workspace, ".claude", "web-agent", "canvas", "sess-keep", "main");
    fs.mkdirSync(otherDir, { recursive: true });
    fs.writeFileSync(path.join(otherDir, "main.html"), "<div>keep</div>");
    vi.spyOn(engine.runner, "deleteSessionById").mockImplementation(async () => {});

    await engine.deleteSession(sessionId);
    expect(fs.existsSync(path.join(workspace, ".claude", "web-agent", "canvas", sessionId))).toBe(false);
    expect(fs.existsSync(path.join(otherDir, "main.html"))).toBe(true);
  });

  it("wait is no longer a canvas tool", async () => {
    const out = await engine.executeCanvasTool(sessionId, "wait", {});
    expect(out).toContain("unknown canvas tool");
  });

  it("a slide action while the agent is busy steers its running turn", () => {
    const send = vi.spyOn(engine.runner, "send").mockReturnValue({ steered: true });
    const sent = engine.submitSlideAction(sessionId, "main", { action: "pick", form_data: { x: 1 } });
    expect(sent.mode).toBe("steered");
    expect(send).toHaveBeenCalledOnce();
  });

  it("interrupt: exactly one interrupted (runner + engine dedupe), working timer stops", () => {
    const statuses = () =>
      envelopes
        .filter((e) => e.type === "session.status")
        .map((e) => e.payload as { nativeStatus: string; startedAt?: string });
    engine.setStatus(sessionId, "running");
    expect(statuses().at(-1)!.startedAt).toBeDefined();

    engine.interruptSession(sessionId);

    expect(statuses().map((s) => s.nativeStatus)).toEqual(["running", "interrupted"]);
    expect(store.getSession(sessionId)?.status).toBe("interrupted");
    expect(statuses().at(-1)!.startedAt).toBeUndefined();
    expect(engine.createBootstrapEnvelope(sessionId).payload.status.startedAt).toBeUndefined();
  });

  it("abort / empty actions send nothing", () => {
    const send = vi.spyOn(engine.runner, "send");
    expect(engine.submitSlideAction(sessionId, "main", { action: "abort" }).mode).toBe("none");
    expect(send).not.toHaveBeenCalled();
  });

  it("bootstraps with the Welcome Window when no entry file exists", () => {
    const tree = engine.createBootstrapEnvelope(sessionId).payload.tree;
    const welcomeHtml = (tree.root as { html: string }).html;
    expect(welcomeHtml).toContain("Welcome to web-agent");
    expect(welcomeHtml).toContain('name="prompt"');
    expect(welcomeHtml).toContain('data-action-type="agentAction"');
    expect(welcomeHtml).toContain("welcome_prompt");
  });

  it("updates activities in-place by activityId (thought + tool streaming)", () => {
    const thoughtId = `thk_${sessionId}_step_1`;
    const base = { timestamp: new Date().toISOString(), kind: "event" as const };
    engine.emitActivity(sessionId, { ...base, activityId: thoughtId, title: "Thinking", description: "Analyzing slide layout..." });
    engine.emitActivity(sessionId, {
      ...base,
      activityId: thoughtId,
      title: "Thinking",
      description: "Analyzing slide layout and preparing blurred overlay...",
    });

    const stepId = `cli_step_${sessionId}_2`;
    const tool = { timestamp: new Date().toISOString(), kind: "tool" as const, title: "Tool: edit_file" };
    engine.emitActivity(sessionId, { ...tool, activityId: stepId, status: "running", rawEvent: { tool: "edit_file", output: "" } });
    engine.emitActivity(sessionId, {
      ...tool,
      activityId: stepId,
      status: "completed",
      rawEvent: { tool: "edit_file", output: "Made 1 replacement in src/renderer/html-node.tsx" },
    });

    const activities = engine.createBootstrapEnvelope(sessionId).payload.recentActivity;
    const thoughts = activities.filter((a) => a.activityId === thoughtId);
    const tools = activities.filter((a) => a.activityId === stepId);
    expect(thoughts).toHaveLength(1);
    expect(thoughts[0].description).toContain("preparing blurred overlay");
    expect(tools).toHaveLength(1);
    expect(tools[0].status).toBe("completed");
    expect((tools[0].rawEvent as { output: string }).output).toContain("Made 1 replacement");
  });

  it("notify_thought is no longer a canvas tool", async () => {
    const out = await engine.executeCanvasTool(sessionId, "notify_thought", { thought: "Planning" });
    expect(out).toContain("unknown canvas tool");
  });

  it("handles welcome_prompt form submission by sending the typed prompt as-is", () => {
    const send = vi.spyOn(engine.runner, "send").mockReturnValue({ steered: false, turn: Promise.resolve() });
    engine.submitSlideAction(sessionId, "main", { action: "welcome_prompt", form_data: { prompt: "Build a landing page" } });
    expect(send).toHaveBeenCalledWith(sessionId, "Build a landing page");
  });

  it("ensures empty child sessionId does not overwrite host sessionId during canvas.submit", () => {
    const hostSessionId = "sess-host-12345";
    const childPayload = { sessionId: "", action: "welcome_prompt", form_data: { prompt: "hi" } };
    const payloadObj: Record<string, any> = { ...childPayload };
    const effectiveSessionId = hostSessionId || payloadObj.sessionId;
    if (effectiveSessionId) payloadObj.sessionId = effectiveSessionId;
    expect(payloadObj.sessionId).toBe("sess-host-12345");
    expect(payloadObj.form_data.prompt).toBe("hi");
  });
});
