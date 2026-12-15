/**
 * Tests: Engine (part ③ — the dissolved adapter, 2-tool live canvas)
 *
 * Covers the route-facing facade: bootstrap (welcome vs entry file on
 * disk), no blocking tool (replies are the next message),
 * runner delegation, interrupt/delete rejectAll ordering, alias
 * handling, SDK-UUID adoption, and permission wiring.
 */

import fs from "fs";
import os from "os";
import path from "path";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Engine } from "@/agent/engine";
import { SessionStore } from "@/agent/session-store";
import { AgentSdkRunner, type SdkQueryFn } from "@/agent/sdk-runner";
import { withApiKey } from "./helpers/api-key-query";
import { PermissionBroker } from "@/agent/permission-broker";
import { createTestPermissionStore } from "@/agent/permission-store";
import { defaultCanvasWatcherManager } from "@/agent/canvas-watcher";
import { buildWelcomeSlideHtml } from "@/agent/welcome-slide";
import type { ServerEvent } from "@/protocol";

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

interface Harness {
  engine: Engine;
  store: SessionStore;
  envelopes: ServerEvent[];
  queryPrompts: string[];
  runner: AgentSdkRunner;
  workspace: string;
  sessionsDir: string;
}

function createHarness(): Harness {
  const workspace = tempDir("wa-engine-ws-");
  const sessionsDir = path.join(tempDir("wa-engine-state-"), "sessions");
  const store = new SessionStore(sessionsDir);
  const perms = createTestPermissionStore(path.join(tempDir("wa-engine-"), "permissions.json"));
  const envelopes: ServerEvent[] = [];
  const queryPrompts: string[] = [];

  // The runner only needs ports; the engine itself is its event port here.
  let engineRef: Engine | undefined;
  const broker = new PermissionBroker({ store: perms, emitRequest: () => {}, emitResolved: () => {} });
  const runner = new AgentSdkRunner({
    events: {
      emitActivity: (id, p) => engineRef?.emitActivity(id, p),
      setStatus: (id, s, m, model) => engineRef?.setStatus(id, s, m, model),
    },
    canvasTools: { execute: async () => "{}" },
    sessions: { getSession: () => ({ workspacePath: workspace }) },
    store: perms,
    broker,
    queryFn: withApiKey(async function* (params) {
      // Streaming-input channel: the first queued user message is the prompt.
      if (typeof params.prompt === "string") {
        queryPrompts.push(params.prompt);
      } else {
        const first = await params.prompt[Symbol.asyncIterator]().next();
        const content = (first.value as any)?.message?.content;
        queryPrompts.push(typeof content === "string" ? content : JSON.stringify(content));
      }
      yield { type: "result", subtype: "success" };
    } as SdkQueryFn),
  });

  const engine = new Engine(store, perms, runner);
  engineRef = engine;
  store.registerSession("sess-test", { workspacePath: workspace });
  engine.subscribe("sess-test", (e) => envelopes.push(e));

  return { engine, store, envelopes, queryPrompts, runner, workspace, sessionsDir };
}

describe("Engine (live canvas)", () => {
  let h: Harness;

  beforeEach(() => {
    h = createHarness();
  });

  afterEach(() => {
    defaultCanvasWatcherManager.stop(h.workspace);
  });

  it("bootstraps with the interactive welcome window when no main.html exists", () => {
    const bootstrap = h.engine.createBootstrapEnvelope("sess-test");
    expect(bootstrap.type).toBe("session.bootstrap");
    expect(bootstrap.payload.tree.root.kind).toBe("html");
    const htmlNode = JSON.stringify(bootstrap.payload.tree);
    expect(htmlNode).toContain("welcome-prompt-form");
    expect(htmlNode).toContain("data-action-type");
    expect(bootstrap.payload.status.nativeStatus).toBeDefined();
    expect(bootstrap.payload.workspacePath).toBe(h.workspace);
    expect(bootstrap.eventId).toMatch(/^sess-test-\d+$/);
  });

  it("welcome slide carries the mandatory free-text field and quick actions", () => {
    const html = buildWelcomeSlideHtml("test-model");
    expect(html).toContain('id="welcome-prompt-form"');
    expect(html).toContain('name="prompt"');
    expect(html).toContain('id="action-dock"');
    expect(html).toContain("agentAction");
    // full-window layout, not a card
    expect(html).not.toMatch(/glass|rounded-3xl|max-w-4xl/);
  });

  it("bootstraps from the entry file on disk (READ DISK replaces transcript replay)", () => {
    const dir = path.join(h.workspace, ".claude", "web-agent", "canvas", "sess-test", "main");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "main.tsx"), "export default function App(){ return <div>disk</div>; }");

    const bootstrap = h.engine.createBootstrapEnvelope("sess-test");
    expect(bootstrap.payload.tree.root.kind).toBe("tsx");
    expect((bootstrap.payload.tree.root as { code: string }).code).toContain("disk");
  });

  it("wait is not a canvas tool (the user's reply is the next user message)", async () => {
    const out = await h.engine.executeCanvasTool("sess-test", "wait", {});
    expect(out).toContain("unknown canvas tool");
    expect(h.queryPrompts).toHaveLength(0);
  });

  it("submitUserInput delegates to the SDK runner", async () => {
    await h.engine.submitUserInput("sess-test", "build me a dashboard");
    expect(h.queryPrompts).toEqual(["build me a dashboard"]);
  });

  it("interruptSession broadcasts interrupted", async () => {
    h.engine.interruptSession("sess-test");

    const statuses = h.envelopes
      .filter((e) => e.type === "session.status")
      .map((e) => (e.payload as { nativeStatus: string }).nativeStatus);
    expect(statuses).toContain("interrupted");
    // canvas.patch restore_screen died — the client restores on session.status
    expect(h.envelopes.some((e) => (e.type as string) === "canvas.patch")).toBe(false);
  });

  it("deleteSession calls deleteSessionById, then drops the sidecar", async () => {
    const deleteSpy = vi.spyOn(h.runner, "deleteSessionById").mockImplementation(async () => {});

    const sidecar = path.join(h.sessionsDir, "sess-test.json");
    expect(fs.existsSync(sidecar)).toBe(true);

    await h.engine.deleteSession("sess-test");
    expect(deleteSpy).toHaveBeenCalledOnce();
    expect(fs.existsSync(sidecar)).toBe(false);
  });

  it("executeCanvasTool rejects the dead render tools and any non-canvas tool", async () => {
    for (const dead of ["render_slide", "patch_slide", "notify_slide", "render_html", "render_tsx", "run_command"]) {
      const out = await h.engine.executeCanvasTool("sess-test", dead, {});
      expect(out, dead).toContain("unknown canvas tool");
    }
  });

  it("ids are stable: canonical is identity and subscribers get broadcasts by that id", () => {
    expect(h.engine.canonical("sess-test")).toBe("sess-test");
    const got: ServerEvent[] = [];
    const unsub = h.engine.subscribe("sess-test", (e) => got.push(e));
    h.engine.broadcast("sess-test", {
      protocol: "1.0",
      eventId: "ev_stable_1",
      nativeSessionId: "native-sess-test",
      emittedAt: new Date().toISOString(),
      type: "session.status",
      payload: { nativeStatus: "ready" },
    });
    expect(got.find((e) => e.eventId === "ev_stable_1")).toBeDefined();
    unsub();
    expect(h.engine.resolveSession("native-sess-test")?.sessionId).toBe("sess-test");
  });

  it("a minted session keeps ONE id: UUID at creation, started persisted, same sidecar", () => {
    const created = h.store.createSession({ workspacePath: h.workspace, model: "m1" });
    expect(created.sessionId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(h.engine.getSession(created.sessionId)).toMatchObject({ workspacePath: h.workspace, started: false });

    h.engine.markStarted(created.sessionId); // system/init seen
    expect(h.engine.getSession(created.sessionId)?.started).toBe(true);

    // sidecars live in the app state dir, not in the workspace
    expect(fs.existsSync(path.join(h.workspace, ".claude", "web-agent", "sessions"))).toBe(false);
    expect(fs.readdirSync(h.sessionsDir).filter((f) => f.endsWith(".json")).sort()).toEqual(
      [`${created.sessionId}.json`, "sess-test.json"].sort()
    );
    const reloaded = new SessionStore(h.sessionsDir);
    expect(reloaded.findSession(created.sessionId)?.started).toBe(true);
  });

  it("permissions: session override wins over global; allow_always persists globally", async () => {
    const store = h.engine.permissionStore;
    store.setSessionOverride(h.engine.canonical("sess-test"), { rules: { Bash: "deny" } });
    expect(h.engine.resolveEffectivePermissions("sess-test").deny).toContain("Bash");

    const requests: Array<{ requestId: string }> = [];
    const broker = new PermissionBroker({
      store,
      emitRequest: (_sid, payload) => requests.push(payload),
      emitResolved: () => {},
    });
    const canUse = broker.createCanUseTool("sess-test", store.resolveEffective("sess-test"));
    const pendingDecision = canUse("Edit", { file_path: "x.txt" }, {});
    await new Promise((r) => setTimeout(r, 5));
    broker.resolveDecision({ requestId: requests[0].requestId, decision: "allow_always" });
    expect(await pendingDecision).toEqual({ behavior: "allow" });
    expect(store.getGlobal().rules.Edit).toBe("allow");
  });
});

describe("Engine: permission mode shown (header + bootstrap)", () => {
  let h: Harness;
  beforeEach(() => {
    h = createHarness();
  });
  afterEach(() => {
    defaultCanvasWatcherManager.stop(h.workspace);
  });

  const shown = () => h.engine.createBootstrapEnvelope("sess-test").payload.status.permissionMode;

  it("not chosen and no query yet: no mode is shown (Claude Code picks at the next query)", () => {
    expect(shown()).toBeUndefined();
    expect(h.engine.permissionModeInEffect("sess-test")).toBeUndefined();
  });

  it("before any query, an explicit choice is shown", () => {
    h.engine.permissionStore.setSessionOverride("sess-test", { mode: "plan" });
    expect(shown()).toBe("plan");
  });

  it("the mode Claude Code reports in system/init wins and is broadcast once", () => {
    h.engine.permissionStore.setSessionOverride("sess-test", { mode: "auto" });
    h.engine.reportPermissionMode("sess-test", "default"); // auto unavailable
    h.engine.reportPermissionMode("sess-test", "default"); // duplicate: no second broadcast
    expect(shown()).toBe("default");
    expect(h.engine.permissionModeInEffect("sess-test")).toBe("default");
    const statuses = h.envelopes.filter((e) => e.type === "session.status" && (e.payload as any).permissionMode === "default");
    expect(statuses).toHaveLength(1);
  });

  it("saving a session mode shows the choice at once, until the next query reports", () => {
    h.engine.permissionStore.setSessionOverride("sess-test", { mode: "auto" });
    h.engine.reportPermissionMode("sess-test", "auto");
    h.engine.permissionStore.setSessionOverride("sess-test", { mode: "plan" });
    h.engine.permissionsChanged("sess-test");
    expect(shown()).toBe("plan");
    h.engine.reportPermissionMode("sess-test", "default");
    expect(shown()).toBe("default");
  });

  it("choosing Claude Code's default clears the shown mode until the next query", () => {
    h.engine.permissionStore.setSessionOverride("sess-test", { mode: "auto" });
    h.engine.reportPermissionMode("sess-test", "auto");
    h.engine.permissionStore.setSessionOverride("sess-test", { mode: null });
    h.engine.permissionsChanged("sess-test");
    expect(shown()).toBeUndefined();
  });

  it("a global save updates sessions that follow the global mode, not ones with their own", () => {
    h.engine.reportPermissionMode("sess-test", "auto");
    h.engine.permissionStore.saveGlobal({ ...h.engine.permissionStore.getGlobal(), mode: "acceptEdits" });
    h.engine.permissionsChanged();
    expect(shown()).toBe("acceptEdits");

    h.engine.permissionStore.setSessionOverride("sess-test", { mode: "plan" });
    h.engine.reportPermissionMode("sess-test", "plan");
    h.engine.permissionStore.saveGlobal({ ...h.engine.permissionStore.getGlobal(), mode: "auto" });
    h.engine.permissionsChanged();
    expect(shown()).toBe("plan");
  });

  it("a report for an unknown session is dropped", () => {
    h.engine.reportPermissionMode("nope", "auto");
    expect(h.engine.permissionModeInEffect("nope")).toBeUndefined();
  });
});
