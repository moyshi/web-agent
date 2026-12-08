/**
 * Tests: background tasks never block the next message.
 *  1. every backgrounded task counts (shells too) → the channel stays in
 *     `background` and a new message starts a turn at once
 *  2. a message waiting on a finishing query is shown after 10 s; ■ ends it
 *  3. background tasks are listed + stoppable one by one (stopTask)
 *  4. split stop: ■ = turn only (query.interrupt), Stop all = stopTask all + close
 *  5. queued messages (Claude Code's queue records) survive a history rebuild
 */

import fs from "fs";
import os from "os";
import path from "path";
import { describe, it, expect, vi } from "vitest";
import { BackgroundTasks } from "@/agent/background-tasks";
import {
  AgentSdkRunner,
  PREVIOUS_RUN_NOTICE_MS,
  TurnCancelledError,
  WAITING_FOR_PREVIOUS_RUN,
  type SdkQueryFn,
} from "@/agent/sdk-runner";
import { createTestPermissionStore } from "@/agent/permission-store";
import { PermissionBroker } from "@/agent/permission-broker";
import { BACKGROUND, REPORT_GRACE_MS } from "@/agent/query-channel";
import { parseTranscriptQueue } from "@/agent/transcript-queue";
import { reconstructActivities, type TranscriptMessage } from "@/agent/canvas-replay";
import { steerActivityId } from "@/agent/sdk-event-map";
import { headerStatus } from "@/app/session/[id]/state/agent-status";
import { buildChat } from "@/app/session/[id]/state/activity-view";
import { initialSessionState, sessionReducer } from "@/app/session/[id]/state/session-reducer";
import type { ActivityPayload, BackgroundTaskPayload } from "@/protocol";
import { withApiKey } from "./helpers/api-key-query";

// ------------------------------------------------------------ harness

const INIT = { type: "system", subtype: "init", session_id: "11111111-2222-3333-4444-555555555555" };
const RESULT = { type: "result", subtype: "success" };
const ERROR_RESULT = { type: "result", subtype: "error_during_execution", is_error: true };
const text = (t: string) => ({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: t }] } });
const bashStarted = (id = "b1", description = "Start-Sleep -Seconds 900") => ({
  type: "system",
  subtype: "task_started",
  task_id: id,
  task_type: "local_bash",
  is_backgrounded: true,
  description,
});
const taskDone = (id = "b1", status = "completed") => ({ type: "system", subtype: "task_notification", task_id: id, status });
const tick = () => new Promise((r) => setTimeout(r, 10));

/**
 * A scripted query: yields what the test feeds; ends when its input ends
 * unless `holdOpen` (a CLI kept alive by something else); stops on abort.
 * Carries interrupt / stopTask spies.
 */
function scriptedQuery(opts: { holdOpen?: boolean } = {}) {
  const inputs: Array<{ content: string; priority?: string; uuid?: string }> = [];
  const pending: unknown[] = [];
  let wake: (() => void) | undefined;
  let inputEnded = false;
  const signals: AbortSignal[] = [];
  const poke = () => {
    wake?.();
    wake = undefined;
  };
  const feed = (...msgs: unknown[]) => {
    pending.push(...msgs);
    poke();
  };
  const interrupt = vi.fn(async () => {});
  const stopTask = vi.fn(async (_id: string) => {});
  let calls = 0;
  const queryFn = ((params: any) => {
    calls++;
    const signal = params.options.abortController.signal as AbortSignal;
    signals.push(signal);
    signal.addEventListener("abort", poke, { once: true });
    (async () => {
      for await (const m of params.prompt as AsyncIterable<any>) {
        inputs.push({ content: m.message.content, priority: m.priority, uuid: m.uuid });
      }
      inputEnded = true;
      poke();
    })();
    const gen = (async function* () {
      for (;;) {
        if (signal.aborted) return;
        const next = pending.shift();
        if (next !== undefined) {
          yield next;
          continue;
        }
        if (inputEnded && !opts.holdOpen) return;
        await new Promise<void>((r) => (wake = r));
      }
    })();
    return Object.assign(gen, { interrupt, stopTask, close: () => {} });
  }) as unknown as SdkQueryFn;
  return { queryFn, inputs, feed, interrupt, stopTask, signals, calls: () => calls };
}

function harness(queryFn: SdkQueryFn) {
  const store = createTestPermissionStore(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "wa-bg-")), "p.json"));
  const statuses: Array<{ status: string; message?: string }> = [];
  const activities: ActivityPayload[] = [];
  const bgLists: BackgroundTaskPayload[][] = [];
  const optionsSeen: any[] = [];
  const runner = new AgentSdkRunner({
    store,
    broker: new PermissionBroker({ store, emitRequest: () => {}, emitResolved: () => {} }),
    events: {
      emitActivity: (_sid, payload) => activities.push(payload),
      setStatus: (_sid, status, message) => statuses.push({ status, message }),
      setBackgroundTasks: (_sid, tasks) => bgLists.push(tasks),
    },
    canvasTools: { execute: async () => "{}" },
    sessions: { getSession: () => ({ workspacePath: process.cwd(), model: "m", started: true }) },
    queryFn: withApiKey(((params: any) => {
      optionsSeen.push(params.options);
      return (queryFn as any)(params);
    }) as unknown as SdkQueryFn),
  });
  return { runner, statuses, activities, bgLists, optionsSeen, names: () => statuses.map((s) => s.status) };
}

// ------------------------------------------------------ 1. counting

describe("BackgroundTasks", () => {
  it("counts a backgrounded shell (local_bash) with its details until its notification", () => {
    const t = new BackgroundTasks(() => Date.parse("2026-12-01T10:00:00Z"));
    expect(t.observe(bashStarted())).toBe(true);
    expect(t.hasBackgroundWork()).toBe(true);
    expect(t.list()).toEqual([
      { taskId: "b1", taskType: "local_bash", description: "Start-Sleep -Seconds 900", startedAt: "2026-12-01T10:00:00.000Z" },
    ]);
    expect(t.observe(taskDone("b1", "stopped"))).toBe(true);
    expect(t.hasBackgroundWork()).toBe(false);
  });

  it("counts monitors / workflows / mcp tasks; never ambient or skip_transcript ones", () => {
    const t = new BackgroundTasks();
    for (const type of ["monitor", "local_workflow", "mcp_task"]) {
      t.observe({ type: "system", subtype: "task_started", task_id: type, task_type: type, is_backgrounded: true });
    }
    t.observe({ type: "system", subtype: "task_started", task_id: "amb", task_type: "local_bash", is_backgrounded: true, ambient: true });
    t.observe({ type: "system", subtype: "task_started", task_id: "skip", task_type: "local_bash", is_backgrounded: true, skip_transcript: true });
    expect(t.list().map((x) => x.taskId)).toEqual(["monitor", "local_workflow", "mcp_task"]);
  });

  it("a foreground shell moved to the background counts; status stopped/killed removes it", () => {
    const t = new BackgroundTasks();
    t.observe({ type: "system", subtype: "task_started", task_id: "fg", task_type: "local_bash", is_backgrounded: false, description: "npm test" });
    expect(t.hasBackgroundWork()).toBe(false);
    t.observe({ type: "system", subtype: "task_updated", task_id: "fg", patch: { is_backgrounded: true } });
    expect(t.list()[0]).toMatchObject({ taskId: "fg", description: "npm test" });
    t.observe({ type: "system", subtype: "task_updated", task_id: "fg", patch: { status: "killed" } });
    expect(t.hasBackgroundWork()).toBe(false);
  });

  it("background_tasks_changed REPLACES the set (a missed edge cannot wedge it)", () => {
    const t = new BackgroundTasks();
    t.observe(bashStarted("b1"));
    expect(
      t.observe({
        type: "system",
        subtype: "background_tasks_changed",
        tasks: [{ task_id: "b2", task_type: "local_bash", description: "server" }, { task_id: "w", task_type: "x", description: "", ambient: true }],
      })
    ).toBe(true);
    expect(t.list().map((x) => x.taskId)).toEqual(["b2"]);
  });
});

// --------------------------------------------- 1. channel stays open

describe("a background shell never blocks the next message", () => {
  it("turn ends in background (generic message), the next message is a new turn on the same query at once", async () => {
    const s = scriptedQuery();
    const h = harness(s.queryFn);
    const first = h.runner.send("sess-bash", "start a sleep in the background") as { turn: Promise<void> };
    s.feed(INIT, bashStarted(), RESULT);
    await first.turn;
    expect(h.names()).toEqual(["running", "completed", "background_work"]);
    expect(h.statuses.at(-1)!.message).toBe(BACKGROUND);
    expect(h.bgLists.at(-1)!.map((t) => t.taskType)).toEqual(["local_bash"]);
    expect(h.runner.backgroundTasks("sess-bash")).toHaveLength(1);

    const second = h.runner.send("sess-bash", "reply only with the word PONG");
    expect(second.steered).toBe(false);
    await tick();
    // pushed into the SAME live query right away — no wait on a finishing query
    expect(s.calls()).toBe(1);
    expect(s.inputs.map((i) => i.content)).toEqual(["start a sleep in the background", "reply only with the word PONG"]);
    expect(h.names().at(-1)).toBe("running");
    s.feed(INIT, text("PONG"), RESULT);
    await (second as { turn: Promise<void> }).turn;
    expect(h.names().at(-1)).toBe("background_work");
  });

  it("declares perTaskStopAffordance on the main query", async () => {
    const s = scriptedQuery();
    const h = harness(s.queryFn);
    const t = h.runner.send("sess-opt", "x") as { turn: Promise<void> };
    s.feed(INIT, RESULT);
    await t.turn;
    expect(h.optionsSeen[0].perTaskStopAffordance).toBe(true);
  });
});

// ------------------------------------------- 2. visible waiting

describe("a message waiting on a finishing query", () => {
  it("is shown after 10 s (status running → ■ usable); ■ ends that query and the message goes on", async () => {
    vi.useFakeTimers();
    try {
      const s = scriptedQuery({ holdOpen: true }); // the CLI never finishes on its own
      const h = harness(s.queryFn);
      const first = h.runner.send("sess-wait", "one") as { turn: Promise<void> };
      s.feed(INIT, RESULT); // no background work → draining, input ended
      await vi.advanceTimersByTimeAsync(10);
      await first.turn.catch(() => {});
      const second = h.runner.send("sess-wait", "two") as { turn: Promise<void> };
      await vi.advanceTimersByTimeAsync(PREVIOUS_RUN_NOTICE_MS - 100);
      expect(h.activities.some((a) => a.title === WAITING_FOR_PREVIOUS_RUN)).toBe(false); // quick = silent
      await vi.advanceTimersByTimeAsync(200);
      const notice = h.activities.find((a) => a.title === WAITING_FOR_PREVIOUS_RUN);
      expect(notice?.status).toBe("running");
      expect(h.statuses.at(-1)).toEqual({ status: "running", message: WAITING_FOR_PREVIOUS_RUN });
      expect(s.calls()).toBe(1);

      h.runner.interrupt("sess-wait"); // ■
      await vi.advanceTimersByTimeAsync(10);
      expect(s.signals[0].aborted).toBe(true);
      expect(s.calls()).toBe(2); // the message opened a fresh query
      expect(h.activities.filter((a) => a.activityId === notice!.activityId).at(-1)?.status).toBe("completed");
      s.feed(INIT, RESULT);
      await vi.advanceTimersByTimeAsync(10);
      await second.turn;
    } finally {
      vi.useRealTimers();
    }
  });

  it("Stop all cancels it visibly (TurnCancelledError + 'Message not delivered')", async () => {
    vi.useFakeTimers();
    try {
      const s = scriptedQuery({ holdOpen: true });
      const h = harness(s.queryFn);
      const first = h.runner.send("sess-wait2", "one") as { turn: Promise<void> };
      s.feed(INIT, RESULT);
      await vi.advanceTimersByTimeAsync(10);
      await first.turn.catch(() => {});
      const second = h.runner.send("sess-wait2", "two") as { turn: Promise<void> };
      const caught = second.turn.catch((e) => e);
      await vi.advanceTimersByTimeAsync(PREVIOUS_RUN_NOTICE_MS + 10);
      await h.runner.stopAll("sess-wait2");
      expect(await caught).toBeInstanceOf(TurnCancelledError);
      expect(h.activities.some((a) => a.title === "Message not delivered")).toBe(true);
      expect(s.calls()).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

// ------------------------------------------- deleted session

describe("a deleted session", () => {
  it("a late SDK message after close() + forget() adds no shell entry", async () => {
    // An SDK stream that ignores the abort and keeps yielding (a late message).
    const pending: unknown[] = [];
    let wake: (() => void) | undefined;
    const feed = (...msgs: unknown[]) => {
      pending.push(...msgs);
      wake?.();
      wake = undefined;
    };
    const queryFn = (() =>
      Object.assign(
        (async function* () {
          for (;;) {
            const next = pending.shift();
            if (next !== undefined) yield next;
            else await new Promise<void>((r) => (wake = r));
          }
        })(),
        { interrupt: async () => {}, close: () => {} }
      )) as unknown as SdkQueryFn;
    const h = harness(queryFn);
    h.runner.send("sess-del", "go");
    feed(INIT, bashStarted("b1"));
    await tick();
    expect(h.runner.shellInfo("sess-del", "b1")).toBeDefined();

    h.runner.close("sess-del");
    h.runner.forget("sess-del");
    feed(bashStarted("b2"), text("late"));
    await tick();
    expect((h.runner as any).shells.has("sess-del")).toBe(false);
    expect(h.runner.shellInfo("sess-del", "b2")).toBeUndefined();
  });
});

// ---------------------------------- 3 + 4. stopTask + split stop

describe("stopping background tasks", () => {
  async function inBackground() {
    const s = scriptedQuery();
    const h = harness(s.queryFn);
    const t = h.runner.send("sess-stop", "go") as { turn: Promise<void> };
    s.feed(INIT, bashStarted("b1"), bashStarted("b2", "server"), RESULT);
    await t.turn;
    return { s, h };
  }

  it("stopBackgroundTask routes to query.stopTask(taskId); an unknown task → false", async () => {
    const { s, h } = await inBackground();
    expect(await h.runner.stopBackgroundTask("sess-stop", "b2")).toBe(true);
    expect(s.stopTask).toHaveBeenCalledWith("b2");
    expect(await h.runner.stopBackgroundTask("sess-stop", "nope")).toBe(false);
    expect(await h.runner.stopBackgroundTask("other-session", "b1")).toBe(false);
    s.feed(taskDone("b2", "stopped"));
    await tick();
    expect(h.bgLists.at(-1)!.map((t) => t.taskId)).toEqual(["b1"]);
  });

  it("■ during a turn with background tasks = query.interrupt() (no abort): the turn ends interrupted, tasks keep running", async () => {
    const { s, h } = await inBackground();
    const t = h.runner.send("sess-stop", "another turn") as { turn: Promise<void> };
    s.feed(INIT, text("working"));
    await tick();
    expect(h.runner.isRunning("sess-stop")).toBe(true);
    h.runner.interrupt("sess-stop");
    expect(s.interrupt).toHaveBeenCalledTimes(1);
    expect(s.signals[0].aborted).toBe(false);
    s.feed(ERROR_RESULT); // the CLI's result for the interrupted turn
    await t.turn;
    expect(h.runner.isRunning("sess-stop")).toBe(false);
    expect(h.names().at(-1)).toBe("interrupted");
    expect(h.runner.backgroundTasks("sess-stop")).toHaveLength(2);
    // still one live query: the next message is a turn on it
    h.runner.send("sess-stop", "next");
    await tick();
    expect(s.calls()).toBe(1);
    expect(h.names().at(-1)).toBe("running");
  });

  it("■ with no turn running leaves the background-only query alone", async () => {
    const { s, h } = await inBackground();
    h.runner.interrupt("sess-stop");
    expect(s.interrupt).not.toHaveBeenCalled();
    expect(s.signals[0].aborted).toBe(false);
    expect(h.runner.backgroundTasks("sess-stop")).toHaveLength(2);
  });

  it("■ during a turn WITHOUT background tasks still aborts the query (as before)", async () => {
    const s = scriptedQuery();
    const h = harness(s.queryFn);
    const t = h.runner.send("sess-plain", "go") as { turn: Promise<void> };
    s.feed(INIT, text("x"));
    await tick();
    h.runner.interrupt("sess-plain");
    await t.turn;
    expect(s.interrupt).not.toHaveBeenCalled();
    expect(s.signals[0].aborted).toBe(true);
  });

  it("the last task stopped and no report turn: idle (never stuck on Working), input ends after the grace", async () => {
    vi.useFakeTimers();
    try {
      const s = scriptedQuery();
      const h = harness(s.queryFn);
      const t = h.runner.send("sess-last", "go") as { turn: Promise<void> };
      s.feed(INIT, bashStarted("b1"), RESULT);
      await vi.advanceTimersByTimeAsync(10);
      await t.turn;
      s.feed(taskDone("b1", "stopped"));
      await vi.advanceTimersByTimeAsync(10);
      expect(h.names().at(-1)).toBe("completed");
      expect(h.runner.isRunning("sess-last")).toBe(false);
      await vi.advanceTimersByTimeAsync(REPORT_GRACE_MS + 10);
      expect(h.names().at(-1)).toBe("ready"); // input ended → the query finished
    } finally {
      vi.useRealTimers();
    }
  });

  it("Stop all = stopTask for every background task, then the query is closed (list cleared)", async () => {
    const { s, h } = await inBackground();
    await h.runner.stopAll("sess-stop");
    expect(s.stopTask.mock.calls.map((c) => c[0]).sort()).toEqual(["b1", "b2"]);
    expect(s.signals[0].aborted).toBe(true);
    expect(h.bgLists.at(-1)).toEqual([]);
    expect(h.runner.backgroundTasks("sess-stop")).toEqual([]);
  });
});

// --------------------------------------------- 5. waiting steers

describe("a steer waits visibly until Claude Code takes it", () => {
  it("live: the steer card is waiting until command_lifecycle started, then the same card clears", async () => {
    const s = scriptedQuery();
    const h = harness(s.queryFn);
    const t = h.runner.send("sess-steer", "run a long command") as { turn: Promise<void> };
    s.feed(INIT);
    await tick();
    expect(h.runner.send("sess-steer", "why you stuck")).toEqual({ steered: true });
    const uuid = s.inputs[1]?.uuid ?? (await tick(), s.inputs[1].uuid)!;
    const card = h.activities.find((a) => a.activityId === steerActivityId(uuid));
    expect(card?.waiting).toBe(true);
    expect(h.runner.waitingSteers("sess-steer")).toEqual([{ uuid, text: "why you stuck" }]);
    s.feed({ type: "command_lifecycle", command_uuid: uuid, state: "queued" });
    await tick();
    expect(h.activities.filter((a) => a.activityId === card!.activityId)).toHaveLength(1);
    s.feed({ type: "command_lifecycle", command_uuid: uuid, state: "completed" }, RESULT);
    await t.turn;
    const updates = h.activities.filter((a) => a.activityId === card!.activityId);
    expect(updates.at(-1)?.waiting).toBe(false);
    expect(h.runner.waitingSteers("sess-steer")).toEqual([]);
  });
});

// Shapes from a real transcript (2026-11-30, "why you stuck").
const SID = "86d34cd8-7fd5-4463-bfd0-f350ace34333";
const jsonl = (entries: unknown[]) => entries.map((e) => JSON.stringify(e)).join("\n");
const user = (uuid: string, content: unknown, ts: string) => ({ type: "user", uuid, timestamp: ts, message: { role: "user", content } });
const asst = (uuid: string, t: string, ts: string) => ({ type: "assistant", uuid, timestamp: ts, message: { role: "assistant", id: `m_${uuid}`, content: [{ type: "text", text: t }] } });
const enqueue = (content: string, ts: string) => ({ type: "queue-operation", operation: "enqueue", timestamp: ts, sessionId: SID, content });
const dequeue = (ts: string) => ({ type: "queue-operation", operation: "dequeue", timestamp: ts, sessionId: SID });
const remove = (content: string, commandUuid: string) => ({ type: "queue-operation", operation: "remove", sessionId: SID, content, reason: "absorbed_mid_turn", commandUuid });
const queuedCommand = (uuid: string, prompt: string, source: string) => ({
  type: "attachment",
  uuid,
  timestamp: "2026-11-30T17:05:39.883Z",
  attachment: { type: "queued_command", prompt, source_uuid: source, commandMode: "prompt" },
});
const NOTE = "<task-notification>\n<task-id>b5</task-id>\n<status>failed</status>\n</task-notification>";

describe("transcript queue records", () => {
  const delivered = [
    enqueue("start the server", "2026-11-30T17:00:00Z"),
    dequeue("2026-11-30T17:00:00Z"),
    user("u1", "start the server", "2026-11-30T17:00:00Z"),
    asst("a1", "starting", "2026-11-30T17:00:01Z"),
    enqueue(NOTE, "2026-11-30T17:00:58Z"),
    enqueue("why you stuck", "2026-11-30T17:05:39Z"),
    user("u2", [{ type: "tool_result", tool_use_id: "t1", content: "moved to background" }], "2026-11-30T17:06:31Z"),
    queuedCommand("att1", "why you stuck", "ec0bbb29-7bd2-4f66-87a2-bacd49012fb0"),
    remove(NOTE, "n1"),
    remove("why you stuck", "ec0bbb29-7bd2-4f66-87a2-bacd49012fb0"),
    asst("a2", "Sorry, the server never started.", "2026-11-30T17:06:34Z"),
  ];

  it("a folded steer is delivered (queued_command attachment); notifications are never shown", () => {
    const q = parseTranscriptQueue(jsonl(delivered));
    expect(q.delivered).toEqual([
      {
        line: 7,
        text: "why you stuck",
        timestamp: "2026-11-30T17:05:39.883Z",
        commandUuid: "ec0bbb29-7bd2-4f66-87a2-bacd49012fb0",
        entryUuid: "att1",
      },
    ]);
    expect(q.pending).toEqual([]);
  });

  it("rebuilt history shows the delivered steer ONCE, at its delivery point, under the live card's id", () => {
    const q = parseTranscriptQueue(jsonl(delivered));
    const messages = delivered.filter((e: any) => e.type === "user" || e.type === "assistant") as TranscriptMessage[];
    const { activities } = reconstructActivities(messages, { queue: q, live: true });
    const titles = activities.map((a) => a.title);
    const steerAt = titles.findIndex((t) => t.includes("why you stuck"));
    expect(titles.filter((t) => t.includes("why you stuck"))).toHaveLength(1);
    expect(activities[steerAt].activityId).toBe(steerActivityId("ec0bbb29-7bd2-4f66-87a2-bacd49012fb0"));
    expect(activities[steerAt].waiting).toBe(false);
    expect(titles.findIndex((t) => t === "Assistant" && activities[titles.indexOf(t)])).toBeLessThan(steerAt);
    expect(activities.at(-1)?.description).toBe("Sorry, the server never started.");
  });

  it("live-tested: getSessionMessages returns the queued_command itself as a user message → still shown once", () => {
    const q = parseTranscriptQueue(jsonl(delivered));
    const messages = delivered
      .filter((e: any) => e.type === "user" || e.type === "assistant" || e.type === "attachment")
      .map((e: any) =>
        e.type === "attachment" ? user(e.uuid, e.attachment.prompt, e.timestamp) : e
      ) as TranscriptMessage[];
    const { activities } = reconstructActivities(messages, { queue: q, live: false });
    const steer = activities.filter((a) => a.description === "why you stuck");
    expect(steer).toHaveLength(1);
    expect(steer[0].activityId).toBe(steerActivityId("ec0bbb29-7bd2-4f66-87a2-bacd49012fb0"));
    // same message, other uuid (fallback: same text + timestamp)
    const renamed = messages.map((m) => (m.uuid === "att1" ? { ...m, uuid: "other" } : m));
    expect(reconstructActivities(renamed, { queue: q, live: false }).activities.filter((a) => a.description === "why you stuck")).toHaveLength(1);
  });

  it("an enqueue not taken yet is a waiting user message at the end, with the live steer's id", () => {
    const entries = [
      enqueue("start", "2026-11-30T17:00:00Z"),
      dequeue("2026-11-30T17:00:00Z"),
      user("u1", "start", "2026-11-30T17:00:00Z"),
      asst("a1", "running a 150 s command", "2026-11-30T17:00:01Z"),
      enqueue("are you there?", "2026-11-30T17:01:00Z"),
    ];
    const q = parseTranscriptQueue(jsonl(entries));
    expect(q.pending).toEqual([{ text: "are you there?", timestamp: "2026-11-30T17:01:00Z" }]);
    const messages = entries.filter((e: any) => e.type === "user" || e.type === "assistant") as TranscriptMessage[];
    const live = reconstructActivities(messages, {
      queue: q,
      live: true,
      waitingSteers: [{ uuid: "live-uuid", text: "are you there?" }],
    }).activities;
    expect(live.at(-1)).toMatchObject({ activityId: steerActivityId("live-uuid"), waiting: true, description: "are you there?" });
    expect(live.filter((a) => a.description === "start")).toHaveLength(1); // the dequeued one is a normal message, once
    // No live query → it can no longer be delivered: no waiting mark.
    const dead = reconstructActivities(messages, { queue: q, live: false }).activities;
    expect(dead.at(-1)?.waiting).toBe(false);
  });

  it("a steer that missed the tool boundary is dequeued later as its own turn → a normal message, not waiting", () => {
    const entries = [
      enqueue("a", "t0"),
      dequeue("t0"),
      user("u1", "a", "t0"),
      enqueue("b", "t1"),
      asst("a1", "done", "t2"),
      dequeue("t3"),
      user("u2", "b", "t3"),
    ];
    const q = parseTranscriptQueue(jsonl(entries));
    expect(q.pending).toEqual([]);
    expect(q.delivered).toEqual([]);
  });
});

// -------------------------------------------------------------- UI

describe("UI view models", () => {
  it("header: Idle · N background task(s) when not working", () => {
    expect(headerStatus("background_work", 1).label).toBe("Idle · 1 background task");
    expect(headerStatus("completed", 2).label).toBe("Idle · 2 background tasks");
    expect(headerStatus("interrupted", 1).label).toBe("Stopped · 1 background task");
    expect(headerStatus("running", 3).label).toBe("Working");
    expect(headerStatus("ready").label).toBe("Idle");
  });

  it("reducer: bootstrap + session.background_tasks replace the list", () => {
    let s = initialSessionState("x");
    const task = { taskId: "b1", taskType: "local_bash", description: "sleep", startedAt: "2026-12-01T00:00:00Z" };
    s = sessionReducer(s, { type: "background_tasks", eventId: "e1", tasks: [task] });
    expect(s.backgroundTasks).toEqual([task]);
    s = sessionReducer(s, { type: "background_tasks", eventId: "e2", tasks: [] });
    expect(s.backgroundTasks).toEqual([]);
  });

  it("chat: a waiting steer carries the waiting mark; once delivered it is a plain message", () => {
    const card: ActivityPayload = {
      activityId: "steer_1",
      timestamp: "t",
      kind: "event",
      title: "You (steered): hi",
      description: "hi",
      status: "completed",
      rawEvent: { type: "user_steer", text: "hi" },
      waiting: true,
    };
    expect(buildChat([card])[0]).toMatchObject({ type: "user", text: "hi", waiting: true });
    expect(buildChat([{ ...card, waiting: false }])[0]).not.toHaveProperty("waiting");
    expect(buildChat([{ ...card, waiting: false, status: "cancelled" }])[0]).toMatchObject({ undelivered: true });
  });
});
