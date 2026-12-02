/**
 * Tests: SDK runner
 * Mocked `query` — no real Claude Code child process is spawned.
 */

import fs from "fs";
import os from "os";
import path from "path";
import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  AgentSdkRunner,
  isSdkSessionUuid,
  STEER_ACK_GRACE_MS,
  SteerError,
  TurnCancelledError,
  type SdkQueryFn,
  permissionModeFallbackNotice,
} from "@/agent/sdk-runner";
import { PermissionStore, createTestPermissionStore } from "@/agent/permission-store";
import { PermissionBroker } from "@/agent/permission-broker";
import { withApiKey } from "./helpers/api-key-query";

function tempStoreFile(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wa-runner-"));
  return path.join(dir, "permissions.json");
}

interface Harness {
  runner: AgentSdkRunner;
  store: PermissionStore;
  envelopes: Array<{ sessionId: string; envelope: Record<string, unknown> }>;
  queryCalls: Array<{ prompt: string; options: Record<string, any> }>;
  /** sessionId → SessionInfo.started as the SessionConfigPort reports it. */
  started: Map<string, boolean | undefined>;
  markedStarted: string[];
  setQuery: (fn: SdkQueryFn) => void;
}

function createHarness(): Harness {
  const store = createTestPermissionStore(tempStoreFile());
  const envelopes: Harness["envelopes"] = [];
  const queryCalls: Harness["queryCalls"] = [];
  const started = new Map<string, boolean | undefined>();
  const markedStarted: string[] = [];
  let queryFn: SdkQueryFn = async function* () {};

  // The runner depends only on the three ports; record what it emits in
  // the same {type, payload} envelope shape the old broadcast hook saw.
  const record = (sessionId: string, type: string, payload: unknown) =>
    envelopes.push({ sessionId, envelope: { type, payload } });

  const runner = new AgentSdkRunner({
    store,
    broker: new PermissionBroker({
      store,
      emitRequest: () => {},
      emitResolved: () => {},
    }),
    events: {
      emitActivity: (sid, payload) => record(sid, "activity.append", payload),
      setStatus: (sid, nativeStatus, message, model) =>
        record(sid, "session.status", { nativeStatus, message, model }),
    },
    canvasTools: { execute: async () => JSON.stringify({ action: "go" }) },
    sessions: {
      getSession: (sid) => ({ workspacePath: process.cwd(), model: "test-model", started: started.get(sid) }),
      markStarted: (sid) => {
        started.set(sid, true);
        markedStarted.push(sid);
      },
    },
    get queryFn() {
      return withApiKey(queryFn);
    },
  });

  return {
    runner,
    store,
    envelopes,
    queryCalls,
    started,
    markedStarted,
    setQuery: (fn) => {
      queryFn = fn;
    },
  };
}

describe("isSdkSessionUuid", () => {
  it("recognises UUIDs and rejects temp ids", () => {
    expect(isSdkSessionUuid("11111111-2222-3333-4444-555555555555")).toBe(true);
    expect(isSdkSessionUuid("sess-123456-random")).toBe(false);
    expect(isSdkSessionUuid("new")).toBe(false);
  });
});

describe("AgentSdkRunner", () => {
  let h: Harness;

  beforeEach(() => {
    h = createHarness();
  });

  it("runs a turn, maps SDK messages to SSE envelopes, and returns to ready", async () => {
    h.setQuery(async function* (params: any) {
      h.queryCalls.push(params);
      yield { type: "system", subtype: "init", session_id: "11111111-2222-3333-4444-555555555555" };
      yield { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "hi" }] } };
      yield { type: "result", subtype: "success", duration_ms: 10 };
    });

    await h.runner.submit("sess-temp-1", "hello");

    const types = h.envelopes.map((e) => e.envelope.type);
    expect(types).toContain("session.status");
    expect(types).not.toContain("session.id"); // ids never change → nothing to announce
    expect(types).toContain("activity.append");
    expect(h.markedStarted).toEqual(["sess-temp-1"]); // system/init → transcript exists
    const running = h.envelopes.find(
      (e) => e.envelope.type === "session.status" && (e.envelope.payload as any).nativeStatus === "running"
    );
    expect(running).toBeDefined();
    const last = h.envelopes[h.envelopes.length - 1];
    expect((last.envelope.payload as any).nativeStatus).toBe("ready");
  });

  it("a minted session starts under its OWN id, then resumes that same id", async () => {
    const id = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    h.started.set(id, false); // createSession() → started: false
    h.setQuery(async function* (params: any) {
      h.queryCalls.push(params);
      yield { type: "system", subtype: "init", session_id: id };
      yield { type: "result", subtype: "success" };
    });

    await h.runner.submit(id, "first");
    expect(h.queryCalls[0].options.sessionId).toBe(id);
    expect(h.queryCalls[0].options.resume).toBeUndefined();
    expect(h.started.get(id)).toBe(true);

    await h.runner.submit(id, "second");
    expect(h.queryCalls[1].options.resume).toBe(id);
    expect(h.queryCalls[1].options.sessionId).toBeUndefined();
  });

  it("an existing UUID session (started unknown) resumes its own id", async () => {
    const uuid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    h.setQuery(async function* (params: any) {
      h.queryCalls.push(params);
      yield { type: "result", subtype: "success" };
    });
    await h.runner.submit(uuid, "continue");
    expect(h.queryCalls[0].options.resume).toBe(uuid);
  });

  it("the id goes to the SDK verbatim — no mapping (a legacy non-UUID id is the SDK's to reject)", async () => {
    h.started.set("sess-legacy", false);
    h.setQuery(async function* (params: any) {
      h.queryCalls.push(params);
      yield { type: "result", subtype: "success" };
    });
    await h.runner.submit("sess-legacy", "one");
    expect(h.queryCalls[0].options.sessionId).toBe("sess-legacy");
  });

  it("configures SDK options", async () => {
    h.setQuery(async function* (params: any) {
      h.queryCalls.push(params);
      yield { type: "result", subtype: "success" };
    });

    await h.runner.submit("sess-opts", "x");
    const options = h.queryCalls[0].options;
    expect(options.includePartialMessages).toBe(true);
    // No mode chosen → omitted: Claude Code picks (settings defaultMode, else default).
    expect(options).not.toHaveProperty("permissionMode");
    // Omitted = SDK loads user + project + local, same as the CLI.
    expect(options).not.toHaveProperty("settingSources");
    expect(options.systemPrompt).toMatchObject({
      type: "preset",
      preset: "claude_code",
    });
    expect((options.systemPrompt as any).append).toContain("reply in their own words");
    // live canvas: only run_js is allowed; render tools, notify_thought and wait are dead
    expect(options.allowedTools).toContain("mcp__canvas__run_js");
    expect(options.allowedTools).not.toContain("mcp__canvas__wait");
    expect(options.allowedTools).not.toContain("mcp__canvas__notify_thought");
    expect(options.allowedTools).not.toContain("mcp__canvas__render_slide");
    expect(options.allowedTools).toContain("Read");
    expect(options.mcpServers.canvas).toBeDefined();
    // The agent gets the process env (auth: src/agent/auth.ts).
    expect(options.env.PATH ?? options.env.Path).toBeDefined();
    expect(typeof options.canUseTool).toBe("function");
    // portal boxes: the box-agent tier is a registered agent type
    expect(options.agents["canvas-box"]).toBeDefined();
    // its SDK-required `prompt` is an unused stub (spawns are intercepted)
    expect(options.agents["canvas-box"].prompt.length).toBeLessThan(200);
    // canvas-only channel guard
    expect(options.hooks.Stop[0].hooks).toHaveLength(1);
    expect((options.systemPrompt as any).append).toContain("data-canvas-box");
    // per-session canvas: the main prompt names THIS session's own dir
    expect((options.systemPrompt as any).append).toContain(".claude/web-agent/canvas/sess-opts/main/");
    expect((options.systemPrompt as any).append).not.toContain("SESSION_DIR");
    // streaming-input channel, not a plain string prompt
    expect(typeof h.queryCalls[0].prompt).not.toBe("string");
  });

  it("serialises turns per session", async () => {
    const order: string[] = [];
    h.setQuery(async function* () {
      order.push("start");
      await new Promise((r) => setTimeout(r, 30));
      order.push("end");
      yield { type: "result", subtype: "success" };
    });

    const p1 = h.runner.submit("sess-serial", "one");
    const p2 = h.runner.submit("sess-serial", "two");
    await Promise.all([p1, p2]);
    expect(order).toEqual(["start", "end", "start", "end"]);
  });

  it("interrupt aborts the active turn and denies pending approvals", async () => {
    let aborted = false;
    h.setQuery(async function* (params: any) {
      // Emulate the real SDK: abort terminates the query mid-stream.
      const signal = params.options.abortController.signal as AbortSignal;
      const interruptibleSleep = (ms: number) =>
        new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            signal.removeEventListener("abort", onAbort);
            resolve();
          }, ms);
          const onAbort = () => {
            clearTimeout(timer);
            resolve();
          };
          if (signal.aborted) onAbort();
          else signal.addEventListener("abort", onAbort, { once: true });
        });
      try {
        yield { type: "system", subtype: "init", session_id: "11111111-2222-3333-4444-555555555555" };
        await interruptibleSleep(500);
        yield { type: "result", subtype: "success" };
      } finally {
        aborted = true;
      }
    });

    const turn = h.runner.submit("sess-int", "long task").catch(() => {});
    await new Promise((r) => setTimeout(r, 20));
    expect(h.runner.isRunning("sess-int")).toBe(true);

    h.runner.interrupt("sess-int");
    await new Promise((r) => setTimeout(r, 20));
    expect(h.runner.isRunning("sess-int")).toBe(false);
    expect(aborted).toBe(true);

    const statuses = h.envelopes
      .filter((e) => e.envelope.type === "session.status")
      .map((e) => (e.envelope.payload as any).nativeStatus);
    expect(statuses).toContain("interrupted");
    await turn;
  });

  it("emits an error activity and failed status on turn failure (network down)", async () => {
    h.setQuery(async function* () {
      throw new Error("connect ECONNREFUSED 127.0.0.1:8080");
    });

    await h.runner.submit("sess-err", "hi");

    const errorActivity = h.envelopes.find(
      (e) => e.envelope.type === "activity.append" && (e.envelope.payload as any).kind === "error"
    );
    expect(errorActivity).toBeDefined();
    expect((errorActivity!.envelope.payload as any).description).toContain("ECONNREFUSED");
    expect((errorActivity!.envelope.payload as any).rawEvent).toMatchObject({ type: "turn_error" });
    expect((errorActivity!.envelope.payload as any).rawEvent.notLoggedIn).toBeUndefined();

    const failed = h.envelopes.find(
      (e) => e.envelope.type === "session.status" && (e.envelope.payload as any).nativeStatus === "failed"
    );
    expect(failed).toBeDefined();
  });

  // No fallbacks (user decision): an SDK refusal is a failed turn, exactly
  // like `claude --resume` / `claude --session-id` — never a silent new chat.
  const failedTurn = (h: Harness) =>
    h.envelopes.find(
      (e) => e.envelope.type === "session.status" && (e.envelope.payload as any).nativeStatus === "failed"
    );

  it("resume of a missing transcript is an error — ONE call, no fresh start", async () => {
    const uuid = "99999999-2222-3333-4444-555555555555";
    h.setQuery(async function* (params: any) {
      h.queryCalls.push(params);
      throw new Error(`No conversation found with session ID: ${uuid}`);
    });

    await h.runner.submit(uuid, "continue");
    expect(h.queryCalls).toHaveLength(1);
    expect(h.queryCalls[0].options.resume).toBe(uuid);
    expect((failedTurn(h)!.envelope.payload as any).message).toContain("No conversation found");
    expect(h.markedStarted).toEqual([]);
  });

  it("a start whose id is already in use is an error — ONE call, no resume", async () => {
    const uuid = "77777777-2222-4333-8444-555555555555";
    h.started.set(uuid, false);
    h.setQuery(async function* (params: any) {
      h.queryCalls.push(params);
      throw new Error(`Session ID ${uuid} is already in use.`);
    });

    await h.runner.submit(uuid, "go");
    expect(h.queryCalls).toHaveLength(1);
    expect(h.queryCalls[0].options.sessionId).toBe(uuid);
    expect((failedTurn(h)!.envelope.payload as any).message).toContain("already in use");
  });
});

describe("AgentSdkRunner.send — steering (D5)", () => {
  /**
   * A fake streaming query that reads its input like the real SDK: the
   * first message starts the turn; while the turn "works" it keeps pulling
   * input, so a steered message lands inside the same turn; then ONE result.
   */
  function steerableQuery(
    calls: Array<Record<string, any>>,
    received: Array<{ content: string; priority?: string }>,
    release: { go?: () => void }
  ): SdkQueryFn {
    return (async function* (params: any) {
      calls.push(params);
      const it = (params.prompt as AsyncIterable<any>)[Symbol.asyncIterator]();
      const first = await it.next();
      received.push({ content: first.value.message.content, priority: first.value.priority });
      yield { type: "system", subtype: "init", session_id: "11111111-2222-3333-4444-555555555555" };
      // Keep reading input (mid-turn) until the test releases the turn.
      const gate = new Promise<void>((r) => (release.go = r));
      const steerUuids: string[] = [];
      const pull = (async () => {
        for (;;) {
          const n = await it.next();
          if (n.done) return;
          received.push({ content: n.value.message.content, priority: n.value.priority });
          if (n.value.uuid) steerUuids.push(n.value.uuid);
        }
      })();
      await gate;
      // Folded in at a tool boundary: the CLI's receipts precede the result.
      for (const command_uuid of steerUuids) {
        yield { type: "command_lifecycle", command_uuid, state: "started" };
        yield { type: "command_lifecycle", command_uuid, state: "completed" };
      }
      yield { type: "result", subtype: "success" };
      void pull;
    }) as unknown as SdkQueryFn;
  }

  const tick = () => new Promise((r) => setTimeout(r, 10));

  it("busy: pushes into the live input with priority 'next' — no new turn, one result", async () => {
    const h = createHarness();
    const calls: Array<Record<string, any>> = [];
    const received: Array<{ content: string; priority?: string }> = [];
    const release: { go?: () => void } = {};
    h.setQuery(steerableQuery(calls, received, release));

    const first = h.runner.send("sess-steer", "build it");
    expect(first.steered).toBe(false);
    await tick();
    expect(h.runner.isRunning("sess-steer")).toBe(true);

    const steer = h.runner.send("sess-steer", "make it blue");
    expect(steer).toEqual({ steered: true });
    await tick();
    expect(received).toEqual([
      { content: "build it", priority: undefined },
      { content: "make it blue", priority: "next" },
    ]);
    expect(h.runner.isRunning("sess-steer")).toBe(true); // still the same turn

    // The SDK doesn't echo it → the runner shows it in the Main tab.
    const act = h.envelopes.find(
      (e) => e.envelope.type === "activity.append" && (e.envelope.payload as any).rawEvent?.type === "user_steer"
    );
    expect(act).toBeDefined();
    expect((act!.envelope.payload as any).title).toBe("You (steered): make it blue");
    expect((act!.envelope.payload as any).box).toBeUndefined();

    release.go!();
    await (first as { turn: Promise<void> }).turn;
    expect(calls).toHaveLength(1); // no extra runTurn / query
    expect(h.runner.isRunning("sess-steer")).toBe(false);
    const statuses = h.envelopes
      .filter((e) => e.envelope.type === "session.status")
      .map((e) => (e.envelope.payload as any).nativeStatus);
    expect(statuses.filter((s) => s === "running")).toHaveLength(1);
    expect(statuses[statuses.length - 1]).toBe("ready");
  });

  it("idle: starts a new turn", async () => {
    const h = createHarness();
    const calls: Array<Record<string, any>> = [];
    h.setQuery(async function* (params: any) {
      calls.push(params);
      yield { type: "result", subtype: "success" };
    });
    const a = h.runner.send("sess-idle", "one");
    expect(a.steered).toBe(false);
    await (a as { turn: Promise<void> }).turn;
    const b = h.runner.send("sess-idle", "two");
    expect(b.steered).toBe(false);
    await (b as { turn: Promise<void> }).turn;
    expect(calls).toHaveLength(2);
  });

  it("torn-down input during a running turn: SteerError, nothing queued", async () => {
    const h = createHarness();
    const calls: Array<Record<string, any>> = [];
    const received: Array<{ content: string; priority?: string }> = [];
    const release: { go?: () => void } = {};
    h.setQuery(steerableQuery(calls, received, release));

    const first = h.runner.send("sess-torn", "build it");
    await tick();
    // Simulate the race: the channel's input ended while the turn is still active.
    (h.runner as any).channels.get("sess-torn").input.end();
    const queuedBefore = (h.runner as any).queues.get("sess-torn");
    expect(() => h.runner.send("sess-torn", "too late")).toThrow(SteerError);
    expect((h.runner as any).queues.get("sess-torn")).toBe(queuedBefore); // no turn queued behind it

    release.go!();
    await (first as { turn: Promise<void> }).turn;
    expect(calls).toHaveLength(1);
    expect(received.map((r) => r.content)).toEqual(["build it"]);
  });

  it("interrupt still aborts a turn that was steered", async () => {
    const h = createHarness();
    const received: Array<{ content: string; priority?: string }> = [];
    const release: { go?: () => void } = {};
    h.setQuery(steerableQuery([], received, release));
    const first = h.runner.send("sess-steer-int", "build it");
    await tick();
    h.runner.send("sess-steer-int", "change course");
    h.runner.interrupt("sess-steer-int");
    await (first as { turn: Promise<void> }).turn; // released by the abort
    expect(h.runner.isRunning("sess-steer-int")).toBe(false);
    const statuses = h.envelopes
      .filter((e) => e.envelope.type === "session.status")
      .map((e) => (e.envelope.payload as any).nativeStatus);
    expect(statuses).toContain("interrupted");
    release.go!();
  });
});

/**
 * A fake streaming query driven by the test: it records every input
 * message (with its uuid) and yields whatever the test feeds it. Like the
 * real CLI it finishes once its input has ended and the feed is drained.
 */
function scriptedQuery() {
  const inputs: Array<{ content: string; priority?: string; uuid?: string }> = [];
  const pending: unknown[] = [];
  let wake: (() => void) | undefined;
  let inputEnded = false;
  const poke = () => {
    wake?.();
    wake = undefined;
  };
  const feed = (...msgs: unknown[]) => {
    pending.push(...msgs);
    poke();
  };
  const queryFn = (async function* (params: any) {
    const signal = params.options.abortController.signal as AbortSignal;
    signal.addEventListener("abort", poke, { once: true });
    (async () => {
      for await (const m of params.prompt as AsyncIterable<any>) {
        inputs.push({ content: m.message.content, priority: m.priority, uuid: m.uuid });
      }
      inputEnded = true;
      poke();
    })();
    for (;;) {
      if (signal.aborted) return;
      const next = pending.shift();
      if (next !== undefined) {
        yield next;
        continue;
      }
      if (inputEnded) return;
      await new Promise<void>((r) => (wake = r));
    }
  }) as unknown as SdkQueryFn;
  return { queryFn, inputs, feed };
}

const tick = () => new Promise((r) => setTimeout(r, 10));
const INIT = { type: "system", subtype: "init", session_id: "11111111-2222-3333-4444-555555555555" };
const text = (t: string) => ({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: t }] } });
const RESULT = { type: "result", subtype: "success" };
const life = (command_uuid: string | undefined, state: string) => ({ type: "command_lifecycle", command_uuid, state });
const statuses = (h: Harness) =>
  h.envelopes.filter((e) => e.envelope.type === "session.status").map((e) => (e.envelope.payload as any).nativeStatus);

describe("AgentSdkRunner.send — steer after the final assistant message (issue 4)", () => {

  it("steer folded into the same turn → one result ends the turn (ready)", async () => {
    const h = createHarness();
    const s = scriptedQuery();
    h.setQuery(s.queryFn);
    const first = h.runner.send("sess-fold", "build it") as { turn: Promise<void> };
    s.feed(INIT);
    await tick();
    expect(h.runner.send("sess-fold", "make it blue")).toEqual({ steered: true });
    await tick();
    const uuid = s.inputs[1].uuid;
    expect(uuid).toMatch(/^[0-9a-f-]{36}$/);
    s.feed(life(uuid, "queued"), life(uuid, "started"), text("blue it is"), life(uuid, "completed"), RESULT);
    await first.turn;
    expect(h.runner.isRunning("sess-fold")).toBe(false);
    expect(statuses(h).at(-1)).toBe("ready");
  });

  it("steer after the final assistant message → first result keeps Working, the second ends it", async () => {
    const h = createHarness();
    const s = scriptedQuery();
    h.setQuery(s.queryFn);
    let settled = false;
    const first = h.runner.send("sess-late", "say hello") as { turn: Promise<void> };
    void first.turn.then(() => (settled = true));
    s.feed(INIT, text("HELLO"));
    await tick();
    expect(h.runner.send("sess-late", "now say PINEAPPLE")).toEqual({ steered: true });
    await tick();
    const uuid = s.inputs[1].uuid;

    // Real order (live-tested): result of turn 1 BEFORE the CLI acks the steer.
    s.feed(RESULT);
    await tick();
    expect(h.runner.isRunning("sess-late")).toBe(true);
    expect(settled).toBe(false);
    expect(statuses(h)).not.toContain("completed"); // the held result drops its status

    s.feed(life(uuid, "queued"), life(uuid, "started"), INIT, text("PINEAPPLE"), RESULT);
    await tick();
    expect(h.runner.isRunning("sess-late")).toBe(true); // still waiting for the steer's receipt
    expect(settled).toBe(false);

    s.feed(life(uuid, "completed"));
    await first.turn;
    expect(h.runner.isRunning("sess-late")).toBe(false);
    const st = statuses(h);
    expect(st.filter((x) => x === "running")).toHaveLength(1);
    expect(st.at(-1)).toBe("ready");
  });

  it("interrupt while held for the second result clears the steer state and stops", async () => {
    const h = createHarness();
    const s = scriptedQuery();
    h.setQuery(s.queryFn);
    const first = h.runner.send("sess-late-int", "say hello") as { turn: Promise<void> };
    s.feed(INIT, text("HELLO"));
    await tick();
    h.runner.send("sess-late-int", "now say PINEAPPLE");
    await tick();
    const channel = (h.runner as any).channels.get("sess-late-int");
    s.feed(RESULT, life(s.inputs[1].uuid, "queued"));
    await tick();
    expect(h.runner.isRunning("sess-late-int")).toBe(true);
    expect(channel.state.phase.kind).toBe("held");
    expect(channel.state.phase.steers.size).toBe(1);

    h.runner.interrupt("sess-late-int");
    await first.turn;
    expect(h.runner.isRunning("sess-late-int")).toBe(false);
    expect(channel.state.phase).toEqual({ kind: "closed", reason: "interrupted" });
    expect(channel.steerGrace).toBeUndefined();
    expect(statuses(h).at(-1)).toBe("interrupted");
  });

  it("a steer the CLI never acknowledges is dropped after the grace period (never stuck on Working)", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      const h = createHarness();
      const s = scriptedQuery();
      h.setQuery(s.queryFn);
      const first = h.runner.send("sess-noack", "say hello") as { turn: Promise<void> };
      s.feed(INIT, text("HELLO"));
      await vi.advanceTimersByTimeAsync(10);
      h.runner.send("sess-noack", "steer");
      s.feed(RESULT);
      await vi.advanceTimersByTimeAsync(10);
      expect(h.runner.isRunning("sess-noack")).toBe(true);
      await vi.advanceTimersByTimeAsync(STEER_ACK_GRACE_MS);
      await first.turn;
      expect(h.runner.isRunning("sess-noack")).toBe(false);
      expect(statuses(h).at(-1)).toBe("ready");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("AgentSdkRunner query-channel lifecycle", () => {
  const TASK_STARTED = { type: "system", subtype: "task_started", task_id: "t1", is_backgrounded: true };
  const TASK_DONE = { type: "system", subtype: "task_notification", task_id: "t1", status: "completed" };

  it("a failed result ends the session on failed, never idle", async () => {
    const h = createHarness();
    h.setQuery(async function* () {
      yield INIT;
      yield { type: "result", subtype: "error_during_execution", is_error: true, result: "boom" };
    });
    await h.runner.submit("sess-fail", "go");
    expect(statuses(h)).toEqual(["running", "failed"]);
  });

  it("a closed (interrupted) query's late messages never reach the next turn", async () => {
    const h = createHarness();
    let releaseOld!: () => void;
    const oldGate = new Promise<void>((r) => (releaseOld = r));
    let releaseNew!: () => void;
    const newGate = new Promise<void>((r) => (releaseNew = r));
    let calls = 0;
    // The old query ignores the abort and keeps talking after its gate.
    h.setQuery(async function* () {
      const n = ++calls;
      yield INIT;
      if (n === 1) {
        await oldGate;
        yield text("OLD late text");
        yield RESULT;
        return;
      }
      await newGate;
      yield RESULT;
    });
    const first = h.runner.send("sess-old", "one") as { turn: Promise<void> };
    await tick();
    h.runner.interrupt("sess-old");
    await first.turn;
    const second = h.runner.send("sess-old", "two") as { turn: Promise<void> };
    await tick();
    expect(statuses(h).at(-1)).toBe("running");
    const mark = h.envelopes.length;

    releaseOld();
    await tick();
    expect(h.envelopes.slice(mark)).toEqual([]); // nothing from the old query
    expect(h.runner.isRunning("sess-old")).toBe(true);

    releaseNew();
    await second.turn;
    expect(statuses(h).at(-1)).toBe("ready");
  });

  it("interrupt cancels turns already queued behind the running one (visible rejection, no new query)", async () => {
    const h = createHarness();
    let calls = 0;
    h.setQuery(async function* (params: any) {
      const n = ++calls;
      yield INIT;
      if (n === 1) {
        const signal = params.options.abortController.signal as AbortSignal;
        await new Promise<void>((r) => signal.addEventListener("abort", () => r(), { once: true }));
        return;
      }
      yield RESULT;
    });
    const first = h.runner.submit("sess-q", "one");
    const queued = h.runner.submit("sess-q", "two");
    await tick();
    h.runner.interrupt("sess-q");
    await first;
    await expect(queued).rejects.toBeInstanceOf(TurnCancelledError);
    expect(calls).toBe(1);
    expect(statuses(h).at(-1)).toBe("interrupted");

    // The queue is usable again afterwards.
    await h.runner.submit("sess-q", "three");
    expect(calls).toBe(2);
    expect(statuses(h).at(-1)).toBe("ready");
  });

  it("a background agent's report turn after a user turn's result shows as running", async () => {
    const h = createHarness();
    const s = scriptedQuery();
    h.setQuery(s.queryFn);
    const first = h.runner.send("sess-bg", "spawn a background agent") as { turn: Promise<void> };
    s.feed(INIT, TASK_STARTED, RESULT);
    await first.turn; // released at the result: background work keeps the query
    expect(statuses(h)).toEqual(["running", "completed", "background_work"]);
    expect(h.runner.hasBackgroundWork("sess-bg")).toBe(true);

    const second = h.runner.send("sess-bg", "meanwhile, this") as { turn: Promise<void> };
    await tick();
    // The agent finishes during the user's turn; the CLI answers its
    // report in a follow-up turn after the user's result.
    s.feed(TASK_DONE, text("done with this"), RESULT, INIT, text("reviewed the report"), RESULT);
    await second.turn;
    await tick(); // the turn settles at its result; the query finishes right after
    expect(statuses(h)).toEqual([
      "running",
      "completed",
      "background_work",
      "running",
      "completed",
      "running",
      "completed",
      "ready",
    ]);
  });
});

describe("AgentSdkRunner.getContextUsage", () => {
  const fakeUsage = { totalTokens: 1234, maxTokens: 200000, percentage: 0.6, categories: [] } as any;

  /** A probe query: empty stream that ends when closed, plus getContextUsage. */
  function probeQuery(calls: Array<Record<string, any>>, closed: { n: number }) {
    return ((params: any) => {
      calls.push(params);
      let stop!: () => void;
      const ended = new Promise<void>((r) => (stop = r));
      const gen = (async function* () {
        await ended;
      })();
      return Object.assign(gen, {
        getContextUsage: async (opts: any) => {
          params.detail = opts?.detail;
          return fakeUsage;
        },
        close: () => {
          closed.n++;
          stop();
        },
      });
    }) as unknown as SdkQueryFn;
  }

  it("idle started session: resume probe, never persisted, closed after", async () => {
    const h = createHarness();
    const calls: Array<Record<string, any>> = [];
    const closed = { n: 0 };
    h.setQuery(probeQuery(calls, closed));
    const uuid = "12121212-2222-4333-8444-555555555555";

    const usage = await h.runner.getContextUsage(uuid);
    expect(usage).toBe(fakeUsage);
    expect(calls).toHaveLength(1);
    expect(calls[0].options.resume).toBe(uuid);
    expect(calls[0].options.persistSession).toBe(false);
    expect(closed.n).toBe(1);
    expect(h.markedStarted).toEqual([]);
    expect(calls[0].detail).toBe("summary"); // fast estimate by default

    await h.runner.getContextUsage(uuid, "full");
    expect(calls[1].detail).toBe("full");
  });

  it("unstarted session: fresh probe without our session id", async () => {
    const h = createHarness();
    const calls: Array<Record<string, any>> = [];
    h.setQuery(probeQuery(calls, { n: 0 }));
    const uuid = "34343434-2222-4333-8444-555555555555";
    h.started.set(uuid, false);

    await h.runner.getContextUsage(uuid);
    expect(calls[0].options.resume).toBeUndefined();
    expect(calls[0].options.sessionId).toBeUndefined();
    expect(calls[0].options.persistSession).toBe(false);
  });

  it("SDK errors surface as-is", async () => {
    const h = createHarness();
    h.setQuery(((params: any) =>
      Object.assign((async function* () {})(), {
        getContextUsage: async () => {
          throw new Error("count_tokens failed");
        },
      })) as unknown as SdkQueryFn);
    await expect(h.runner.getContextUsage("56565656-2222-4333-8444-555555555555")).rejects.toThrow(
      "count_tokens failed"
    );
  });
});

describe("auto permission mode", () => {
  const INIT_ID = "abababab-2222-4333-8444-555555555555";

  it("passes auto to the main query and to box queries", async () => {
    const h = createHarness();
    h.store.setGlobalMode("auto");
    h.setQuery(async function* (params: any) {
      h.queryCalls.push(params);
      yield { type: "result", subtype: "success" };
    });
    await h.runner.submit("sess-auto", "x");
    expect(h.queryCalls[0].options.permissionMode).toBe("auto");
    const box = (h.runner as any).buildBoxOptions("sess-auto", "charts", new AbortController());
    expect(box.permissionMode).toBe("auto");
  });

  it("a session override to auto reaches the next query", async () => {
    const h = createHarness();
    h.setQuery(async function* (params: any) {
      h.queryCalls.push(params);
      yield { type: "result", subtype: "success" };
    });
    await h.runner.submit("sess-ov", "one");
    h.store.setSessionOverride("sess-ov", { mode: "auto" });
    await h.runner.submit("sess-ov", "two");
    expect(h.queryCalls.map((c) => c.options.permissionMode)).toEqual([undefined, "auto"]);
  });

  it("warns when Claude Code runs the query in another mode than auto (unavailable)", async () => {
    const h = createHarness();
    h.store.setGlobalMode("auto");
    h.setQuery(async function* () {
      yield { type: "system", subtype: "init", session_id: INIT_ID, permissionMode: "default", model: "claude-haiku-4-5" };
      yield { type: "system", subtype: "init", session_id: INIT_ID, permissionMode: "default" };
      yield { type: "result", subtype: "success" };
    });
    await h.runner.submit(INIT_ID, "x");
    const warnings = h.envelopes
      .map((e) => e.envelope.payload as any)
      .filter((p) => p?.rawEvent?.type === "permission_mode_fallback");
    expect(warnings).toHaveLength(1); // once per query
    expect(warnings[0]).toMatchObject({ kind: "warning", title: "Auto mode is unavailable" });
    expect(warnings[0].description).toContain("claude-haiku-4-5");
    expect(warnings[0].rawEvent).toMatchObject({ requested: "auto", actual: "default" });
  });

  it("no warning when auto runs as auto, or when auto was not asked for", () => {
    expect(permissionModeFallbackNotice("auto", { permissionMode: "auto" })).toBeNull();
    expect(permissionModeFallbackNotice("default", { permissionMode: "default" })).toBeNull();
    expect(permissionModeFallbackNotice("plan", { permissionMode: "default" })).toBeNull();
    expect(permissionModeFallbackNotice("auto", {})).toBeNull();
    expect(permissionModeFallbackNotice("auto", { permissionMode: "default" })?.kind).toBe("warning");
    // Not chosen: Claude Code picked the mode itself, nothing to warn about.
    expect(permissionModeFallbackNotice(undefined, { permissionMode: "default" })).toBeNull();
    expect(permissionModeFallbackNotice(undefined, { permissionMode: "auto" })).toBeNull();
  });
});

describe("permission mode: not chosen vs explicit", () => {
  const INIT_ID = "cdcdcdcd-2222-4333-8444-555555555555";

  function harnessReporting() {
    const h = createHarness();
    const reported: Array<[string, string]> = [];
    (h.runner as any).deps.events.reportPermissionMode = (sid: string, mode: string) => reported.push([sid, mode]);
    return { h, reported };
  }

  it("not chosen: main and box queries omit permissionMode, no warning, the init mode is reported", async () => {
    const { h, reported } = harnessReporting();
    h.setQuery(async function* (params: any) {
      h.queryCalls.push(params);
      yield { type: "system", subtype: "init", session_id: INIT_ID, permissionMode: "acceptEdits" };
      yield { type: "result", subtype: "success" };
    });
    await h.runner.submit(INIT_ID, "x");
    expect(h.queryCalls[0].options).not.toHaveProperty("permissionMode");
    const box = (h.runner as any).buildBoxOptions(INIT_ID, "charts", new AbortController());
    expect(box).not.toHaveProperty("permissionMode");
    expect(reported).toEqual([[INIT_ID, "acceptEdits"]]);
    const warnings = h.envelopes.filter((e) => (e.envelope.payload as any)?.rawEvent?.type === "permission_mode_fallback");
    expect(warnings).toHaveLength(0);
  });

  it("an explicit 'default' is passed as-is (beats the settings' defaultMode)", async () => {
    const { h } = harnessReporting();
    h.store.setGlobalMode("default");
    h.setQuery(async function* (params: any) {
      h.queryCalls.push(params);
      yield { type: "result", subtype: "success" };
    });
    await h.runner.submit(INIT_ID, "x");
    expect(h.queryCalls[0].options.permissionMode).toBe("default");
  });

  it("plan mode is still passed when chosen", async () => {
    const { h } = harnessReporting();
    h.store.setSessionOverride(INIT_ID, { mode: "plan" });
    h.setQuery(async function* (params: any) {
      h.queryCalls.push(params);
      yield { type: "result", subtype: "success" };
    });
    await h.runner.submit(INIT_ID, "x");
    expect(h.queryCalls[0].options.permissionMode).toBe("plan");
  });
});
