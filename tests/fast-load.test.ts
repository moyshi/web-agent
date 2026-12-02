/**
 * Tests: opening an existing session fast.
 *
 *  - C1: the activity history is rebuilt from the transcript only when the
 *    in-memory log is out of date (no stamp yet = server restart, or the
 *    transcript's mtime moved without this app's turn = changed outside)
 *  - C2: /api/events sends the bootstrap (canvas) at once; when a rebuild
 *    is needed, a second bootstrap with the full history follows
 */

import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Engine, defaultEngine } from "@/agent/engine";
import { SessionStore, defaultSessionManager } from "@/agent/session-store";
import { createTestPermissionStore } from "@/agent/permission-store";
import { defaultCanvasWatcherManager } from "@/agent/canvas-watcher";
import { GET as getEvents } from "@/app/api/events/route";
import { EMPTY_QUEUE } from "@/agent/transcript-queue";

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const loopback = (url: string) => new Request(`http://127.0.0.1:3000${url}`, { headers: { host: "127.0.0.1:3000" } });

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

  it("no transcript on disk → never current (nothing to match)", async () => {
    const { engine, store } = setup();
    const bare = store.createSession({ workspacePath: tempDir("wa-fast-bare-") });
    await engine.loadActivityHistory(bare.sessionId);
    expect(await engine.activityHistoryIsCurrent(bare.sessionId)).toBe(false);
  });
});

describe("C2: canvas first, history second", () => {
  /** Reads SSE frames until `count` session.bootstrap events arrived (or the timeout). */
  async function readBootstraps(res: Response, count: number, timeoutMs = 2000) {
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    const deadline = Date.now() + timeoutMs;
    while ((text.match(/event: session\.bootstrap/g) ?? []).length < count && Date.now() < deadline) {
      const next = await Promise.race([
        reader.read(),
        new Promise<{ done: true; value: undefined }>((r) => setTimeout(() => r({ done: true, value: undefined }), 100)),
      ]);
      if (next.value) text += decoder.decode(next.value);
    }
    await reader.cancel();
    return (text.match(/event: session\.bootstrap/g) ?? []).length;
  }

  it("out of date: the bootstrap is sent before the rebuild finishes, a full one after it", async () => {
    const { session, ws } = startedSession(defaultSessionManager);
    vi.spyOn(defaultEngine, "activityHistoryIsCurrent").mockResolvedValue(false);
    let release!: () => void;
    const load = vi
      .spyOn(defaultEngine, "loadActivityHistory")
      .mockImplementation(() => new Promise<void>((r) => (release = r)));

    const res = await getEvents(loopback(`/api/events?sessionId=${session.sessionId}&pageId=p1`) as any);
    expect(res.status).toBe(200);
    expect(load).toHaveBeenCalledTimes(1);
    // The rebuild is still running, yet the first bootstrap is already out.
    const reader = res.body!.getReader();
    const first = new TextDecoder().decode((await reader.read()).value);
    expect(first).toContain("event: session.bootstrap");
    release();
    let rest = "";
    while (!rest.includes("event: session.bootstrap")) rest += new TextDecoder().decode((await reader.read()).value);
    await reader.cancel();
    defaultCanvasWatcherManager.stop(ws);
  });

  it("current: one bootstrap, no transcript read", async () => {
    const { session, ws } = startedSession(defaultSessionManager);
    vi.spyOn(defaultEngine, "activityHistoryIsCurrent").mockResolvedValue(true);
    const load = vi.spyOn(defaultEngine, "loadActivityHistory");
    const res = await getEvents(loopback(`/api/events?sessionId=${session.sessionId}&pageId=p1`) as any);
    expect(await readBootstraps(res, 2, 400)).toBe(1);
    expect(load).not.toHaveBeenCalled();
    defaultCanvasWatcherManager.stop(ws);
  });
});
