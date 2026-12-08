/**
 * Tests: real sessions only + regular-Claude error behaviour.
 *
 *  - an id is valid only if WE created it (sidecar) or the SDK has a
 *    transcript for it (e.g. a plain `claude` CLI session) — anything else
 *    is "Unknown session", never a made-up record
 *  - emits for an unknown (deleted) session are dropped, not resurrected
 *  - routes: session subscriptions and /api/chat answer 400/404 instead of inventing
 *  - fork: registers the SDK fork as a real session (sidecar, started)
 */

import fs from "fs";
import os from "os";
import path from "path";
import { describe, it, expect, afterEach, vi } from "vitest";
import { Engine, defaultEngine } from "@/agent/engine";
import { SessionStore, defaultSessionManager } from "@/agent/session-store";
import { createTestPermissionStore } from "@/agent/permission-store";
import { defaultCanvasWatcherManager } from "@/agent/canvas-watcher";
import { NotFoundError } from "@/shared/errors";
import { StreamHub } from "@/transport/stream-hub";
import { subscribeTopic } from "@/transport/stream-topics";
import { POST as postChat } from "@/app/api/chat/route";
import { POST as postFork } from "@/app/api/sessions/[sessionId]/fork/route";
import type { ServerEvent } from "@/protocol";

const UNKNOWN = "deadbeef-0000-4000-8000-000000000000";

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function newEngine() {
  const store = new SessionStore();
  const perms = createTestPermissionStore(path.join(tempDir("wa-real-"), "permissions.json"));
  return { store, engine: new Engine(store, perms) };
}

const loopback = (url: string, init?: RequestInit) =>
  new Request(`http://127.0.0.1:3000${url}`, { ...init, headers: { host: "127.0.0.1:3000", ...(init?.headers ?? {}) } });

afterEach(() => {
  vi.restoreAllMocks();
});

describe("no made-up sessions", () => {
  it("an unknown id is NotFoundError everywhere a client can reach — no record is created", async () => {
    const { store, engine } = newEngine();
    vi.spyOn(engine.runner, "sessionInfo").mockResolvedValue(undefined); // no SDK transcript either

    await expect(engine.openSession(UNKNOWN)).rejects.toBeInstanceOf(NotFoundError);
    await expect(engine.submitUserInput(UNKNOWN, "hi")).rejects.toThrow(/Unknown session/);
    expect(() => engine.createBootstrapEnvelope(UNKNOWN)).toThrow(/Unknown session/);
    await expect(engine.executeCanvasTool(UNKNOWN, "run_js", { code: "return 1" })).rejects.toThrow(/Unknown session/);
    expect(() => store.setSessionModel(UNKNOWN, { model: "m" })).toThrow(NotFoundError);
    expect(store.findSession(UNKNOWN)).toBeUndefined();
  });

  it("emits for an unknown session are dropped, not resurrected", () => {
    const { store, engine } = newEngine();
    const got: ServerEvent[] = [];
    engine.subscribe(UNKNOWN, (e) => got.push(e));
    engine.setStatus(UNKNOWN, "ready");
    engine.emitActivity(UNKNOWN, { activityId: "a", timestamp: new Date().toISOString(), kind: "event", title: "x" });
    expect(got).toHaveLength(0);
    expect(store.findSession(UNKNOWN)).toBeUndefined();
  });

  it("a session with an SDK transcript (plain claude CLI) is registered from it: its cwd, started", async () => {
    const { store, engine } = newEngine();
    const ws = tempDir("wa-cli-ws-");
    const cliId = "c1100000-0000-4000-8000-000000000001";
    vi.spyOn(engine.runner, "sessionInfo").mockResolvedValue({
      sessionId: cliId,
      summary: "from the CLI",
      lastModified: Date.now(),
      cwd: ws,
    } as any);

    const session = await engine.openSession(cliId);
    expect(session).toMatchObject({ sessionId: cliId, workspacePath: ws, started: true });
    expect(store.findSession(cliId)?.workspacePath).toBe(ws);
    defaultCanvasWatcherManager.stop(ws);
  });

  it("a deleted session becomes unknown (memory record + sidecar gone)", async () => {
    const { store, engine } = newEngine();
    const ws = tempDir("wa-del-ws-");
    const created = store.createSession({ workspacePath: ws });
    vi.spyOn(engine.runner, "deleteSessionById").mockResolvedValue(undefined);
    vi.spyOn(engine.runner, "sessionInfo").mockResolvedValue(undefined);

    await engine.deleteSession(created.sessionId);
    expect(store.findSession(created.sessionId)).toBeUndefined();
    await expect(engine.openSession(created.sessionId)).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe("routes answer errors instead of inventing sessions", () => {
  it("session subscription: no sessionId → 400 (no sess-default); unknown id → 404", async () => {
    vi.spyOn(defaultEngine.runner, "sessionInfo").mockResolvedValue(undefined);
    const hub = new StreamHub();
    const closeStream = hub.attach("c", { sendRaw: () => true });
    const sub = (topic: string) => subscribeTopic(hub, { client: "c", topic, pageId: "p", on: true });
    expect(await sub("session:")).toMatchObject({ ok: false, status: 400 });
    const unknown = await sub(`session:${UNKNOWN}`);
    expect(unknown).toMatchObject({ ok: false, status: 404 });
    expect(unknown.ok === false && unknown.error).toContain("Unknown session");
    expect(defaultSessionManager.findSession("sess-default")).toBeUndefined();
    closeStream(true);
  });

  it("POST /api/chat: unknown id → 404, nothing submitted", async () => {
    const submit = vi.spyOn(defaultEngine, "submitUserInput");
    const res = await postChat(
      loopback("/api/chat", { method: "POST", body: JSON.stringify({ sessionId: UNKNOWN, message: "hi" }) })
    );
    expect(res.status).toBe(404);
    expect(submit).not.toHaveBeenCalled();
  });
});

describe("fork", () => {
  it("registers the SDK fork as a real session with the source's workspace + model", async () => {
    const ws = tempDir("wa-fork-ws-");
    const source = defaultSessionManager.createSession({ workspacePath: ws, model: "m-src" });
    defaultSessionManager.markStarted(source.sessionId);
    const forkId = "f0f0f0f0-0000-4000-8000-000000000002";
    const fork = vi.spyOn(defaultEngine.runner, "forkSessionById").mockResolvedValue(forkId);

    const res = await postFork(loopback(`/api/sessions/${source.sessionId}/fork`, { method: "POST" }), {
      params: Promise.resolve({ sessionId: source.sessionId }),
    });
    expect(res.status).toBe(200);
    expect((await res.json()).sessionId).toBe(forkId);
    expect(fork).toHaveBeenCalledWith(source.sessionId, ws);
    expect(defaultSessionManager.findSession(forkId)).toMatchObject({
      workspacePath: ws,
      model: "m-src",
      started: true,
    });
  });

  it("a session with no messages yet cannot be forked (400); unknown source → 404", async () => {
    const fresh = defaultSessionManager.createSession({ workspacePath: tempDir("wa-fork2-") });
    const fork = vi.spyOn(defaultEngine.runner, "forkSessionById");
    const res = await postFork(loopback(`/api/sessions/${fresh.sessionId}/fork`, { method: "POST" }), {
      params: Promise.resolve({ sessionId: fresh.sessionId }),
    });
    expect(res.status).toBe(400);
    expect(fork).not.toHaveBeenCalled();

    vi.spyOn(defaultEngine.runner, "sessionInfo").mockResolvedValue(undefined);
    const unknown = await postFork(loopback(`/api/sessions/${UNKNOWN}/fork`, { method: "POST" }), {
      params: Promise.resolve({ sessionId: UNKNOWN }),
    });
    expect(unknown.status).toBe(404);
  });
});
