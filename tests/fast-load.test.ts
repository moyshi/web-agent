/**
 * Tests: opening an existing session fast.
 *
 *  - C1: the activity history is rebuilt from the transcript only when the
 *    in-memory log is out of date (no stamp yet = server restart, or the
 *    transcript's mtime moved without this app's turn = changed outside)
 *  - C2: a session subscription sends the bootstrap (canvas) at once; when
 *    a rebuild is needed, a second bootstrap with the full history follows;
 *    mid-turn (this app's query live) nothing is rebuilt, box cards stay
 */

import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Engine, defaultEngine } from "@/agent/engine";
import { SessionStore, defaultSessionManager } from "@/agent/session-store";
import { createTestPermissionStore } from "@/agent/permission-store";
import { defaultCanvasWatcherManager } from "@/agent/canvas-watcher";
import { StreamHub } from "@/transport/stream-hub";
import { EMPTY_QUEUE } from "@/agent/transcript-queue";
import { openSessionTopic, type SessionTopic } from "./helpers/session-topic";

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}


let configDir: string;
const savedConfigDir = process.env.CLAUDE_CONFIG_DIR;

beforeEach(() => {
  configDir = tempDir("wa-fast-cfg-");
  process.env.CLAUDE_CONFIG_DIR = configDir;
});

afterEach(() => {
  vi.restoreAllMocks();
  if (savedConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
});

/** A started session with a transcript file under the temp CLAUDE_CONFIG_DIR. */
function startedSession(store: SessionStore) {
  const ws = tempDir("wa-fast-ws-");
  const session = store.createSession({ workspacePath: ws });
  store.markStarted(session.sessionId);
  const project = path.join(configDir, "projects", "C--proj");
  fs.mkdirSync(project, { recursive: true });
  const transcript = path.join(project, `${session.sessionId}.jsonl`);
  fs.writeFileSync(transcript, '{"type":"user"}\n');
  return { session, transcript, ws };
}

/** Moves the transcript's mtime (a write from outside, e.g. the CLI). */
function touch(file: string, secondsLater: number) {
  const t = new Date(Date.now() + secondsLater * 1000);
  fs.utimesSync(file, t, t);
}

describe("C1: rebuild the activity history only when needed", () => {
  function setup() {
    const store = new SessionStore();
    const engine = new Engine(store, createTestPermissionStore(path.join(tempDir("wa-fast-p-"), "p.json")));
    const fetchTranscript = vi.spyOn(engine.runner, "fetchTranscript").mockResolvedValue({ messages: [], queue: EMPTY_QUEUE });
    return { store, engine, fetchTranscript, ...startedSession(store) };
  }

  it("no stamp (fresh server) → out of date; after a rebuild → current, no second read", async () => {
    const { engine, session, fetchTranscript } = setup();
    expect(await engine.activityHistoryIsCurrent(session.sessionId)).toBe(false);
    await engine.loadActivityHistory(session.sessionId);
    expect(fetchTranscript).toHaveBeenCalledTimes(1);
    expect(await engine.activityHistoryIsCurrent(session.sessionId)).toBe(true);
  });

  it("the transcript changed outside the app → out of date again", async () => {
    const { engine, session, transcript } = setup();
    await engine.loadActivityHistory(session.sessionId);
    touch(transcript, 5);
    expect(await engine.activityHistoryIsCurrent(session.sessionId)).toBe(false);
  });

  it("this app's own turn ending re-stamps the log (its live events kept it current)", async () => {
    const { engine, session, transcript } = setup();
    await engine.loadActivityHistory(session.sessionId);
    engine.setStatus(session.sessionId, "running");
    touch(transcript, 5); // the turn wrote to the transcript
    engine.setStatus(session.sessionId, "ready");
    await vi.waitFor(async () => expect(await engine.activityHistoryIsCurrent(session.sessionId)).toBe(true));
  });

  it("mid-turn (this app's main query is live) → current: a reconnect keeps box + host cards", async () => {
    const { engine, session, transcript, fetchTranscript } = setup();
    await engine.loadActivityHistory(session.sessionId);
    vi.spyOn(engine.runner, "hasLiveQuery").mockReturnValue(true);
    const ts = new Date().toISOString();
    engine.emitActivity(session.sessionId, { activityId: "box_a1", timestamp: ts, kind: "tool", title: "Box tool", box: "b" });
    engine.emitActivity(session.sessionId, { activityId: "act_int_1", timestamp: ts, kind: "event", title: "Execution Interrupted" });
    touch(transcript, 5); // the running turn writes to the transcript
    expect(await engine.activityHistoryIsCurrent(session.sessionId)).toBe(true);
    expect(fetchTranscript).toHaveBeenCalledTimes(1);
    const ids = engine.createBootstrapEnvelope(session.sessionId).payload.recentActivity.map((a) => a.activityId);
    expect(ids).toEqual(expect.arrayContaining(["box_a1", "act_int_1"]));
  });

  it("not live and changed outside → out of date (the CLI ran)", async () => {
    const { engine, session, transcript } = setup();
    await engine.loadActivityHistory(session.sessionId);
    vi.spyOn(engine.runner, "hasLiveQuery").mockReturnValue(false);
    touch(transcript, 5);
    expect(await engine.activityHistoryIsCurrent(session.sessionId)).toBe(false);
  });

  it("a rebuild keeps the box agents' cards (no transcript has them), merged by time", async () => {
    const { engine, session, fetchTranscript } = setup();
    engine.emitActivity(session.sessionId, {
      activityId: "box_a1",
      timestamp: "2026-01-01T00:00:02.000Z",
      kind: "tool",
      title: "Box tool",
      box: "b",
    });
    fetchTranscript.mockResolvedValue({
      messages: [
        { type: "user", uuid: "u1", timestamp: "2026-01-01T00:00:01.000Z", message: { role: "user", content: "hi" } },
        { type: "user", uuid: "u2", timestamp: "2026-01-01T00:00:03.000Z", message: { role: "user", content: "again" } },
      ],
      queue: EMPTY_QUEUE,
    } as any);
    await engine.loadActivityHistory(session.sessionId);
    const list = engine.createBootstrapEnvelope(session.sessionId).payload.recentActivity;
    const boxIdx = list.findIndex((a) => a.activityId === "box_a1");
    expect(boxIdx).toBeGreaterThan(0);
    expect(list.length).toBeGreaterThan(boxIdx + 1);
  });

  it("no transcript on disk → never current (nothing to match)", async () => {
    const { engine, store } = setup();
    const bare = store.createSession({ workspacePath: tempDir("wa-fast-bare-") });
    await engine.loadActivityHistory(bare.sessionId);
    expect(await engine.activityHistoryIsCurrent(bare.sessionId)).toBe(false);
  });
});

describe("C2: canvas first, history second (session topic on the shared stream)", () => {
  const hub = new StreamHub();
  const bootstraps = (t: SessionTopic) => t.frames.filter((f) => f.event === "session.bootstrap").length;

  it("out of date: the bootstrap is sent before the rebuild finishes, a full one after it", async () => {
    const { session, ws } = startedSession(defaultSessionManager);
    vi.spyOn(defaultEngine, "activityHistoryIsCurrent").mockResolvedValue(false);
    let release!: () => void;
    const load = vi
      .spyOn(defaultEngine, "loadActivityHistory")
      .mockImplementation(() => new Promise<void>((r) => (release = r)));

    const page = await openSessionTopic(hub, session.sessionId, "p1");
    expect(page.result).toEqual({ ok: true });
    expect(load).toHaveBeenCalledTimes(1);
    // The rebuild is still running, yet the first bootstrap is already out.
    expect(bootstraps(page)).toBe(1);
    release();
    await vi.waitFor(() => expect(bootstraps(page)).toBe(2));
    page.close();
    defaultCanvasWatcherManager.stop(ws);
  });

  it("current: one bootstrap, no transcript read", async () => {
    const { session, ws } = startedSession(defaultSessionManager);
    vi.spyOn(defaultEngine, "activityHistoryIsCurrent").mockResolvedValue(true);
    const load = vi.spyOn(defaultEngine, "loadActivityHistory");
    const page = await openSessionTopic(hub, session.sessionId, "p1");
    await new Promise((r) => setTimeout(r, 100));
    expect(bootstraps(page)).toBe(1);
    expect(load).not.toHaveBeenCalled();
    page.close();
    defaultCanvasWatcherManager.stop(ws);
  });

  it("mid-turn reconnect / second tab: box and host cards stay (no rebuild while this app's query is live)", async () => {
    const { session, ws, transcript } = startedSession(defaultSessionManager);
    vi.spyOn(defaultEngine.runner, "fetchTranscript").mockResolvedValue({ messages: [], queue: EMPTY_QUEUE });
    await defaultEngine.loadActivityHistory(session.sessionId); // stamped
    vi.spyOn(defaultEngine.runner, "hasLiveQuery").mockReturnValue(true);
    const ts = new Date().toISOString();
    defaultEngine.emitActivity(session.sessionId, { activityId: "box_a1", timestamp: ts, kind: "tool", title: "Box tool", box: "b" });
    defaultEngine.emitActivity(session.sessionId, { activityId: "act_int_1", timestamp: ts, kind: "event", title: "Execution Interrupted" });
    touch(transcript, 5); // the running turn wrote to the transcript
    const load = vi.spyOn(defaultEngine, "loadActivityHistory");

    const page = await openSessionTopic(hub, session.sessionId, "p2", { takeOver: true });
    await new Promise((r) => setTimeout(r, 100));
    expect(load).not.toHaveBeenCalled();
    expect(bootstraps(page)).toBe(1);
    const ids = page.frames
      .find((f) => f.event === "session.bootstrap")!
      .data.payload.recentActivity.map((a: { activityId: string }) => a.activityId);
    expect(ids).toEqual(expect.arrayContaining(["box_a1", "act_int_1"]));
    page.close();
    defaultCanvasWatcherManager.stop(ws);
  });
});