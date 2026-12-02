/**
 * Tests: the per-query channel machine (src/agent/query-channel.ts) — pure.
 */

import { describe, it, expect } from "vitest";
import {
  BACKGROUND,
  ENDED_MID_TURN,
  FAILED,
  INTERRUPTED,
  REPORT_GRACE_MS,
  REVIEWING,
  STEER_ACK_GRACE_MS,
  WORKING,
  acceptsTurn,
  isClosed,
  isTurnActive,
  openChannel,
  transition,
  type ChannelEvent,
  type ChannelPhase,
  type ChannelState,
  type PendingSteer,
} from "@/agent/query-channel";

const T0 = 1_000_000;
const ctx = (over: Partial<{ now: number; backgroundWork: boolean }> = {}) => ({
  now: T0,
  backgroundWork: false,
  ...over,
});
const st = (phase: ChannelPhase, lifecycleSeen = false): ChannelState => ({ phase, lifecycleSeen });
const steers = (...entries: Array<[string, PendingSteer["progress"], number?]>) =>
  new Map(entries.map(([id, progress, at]) => [id, { progress, pushedAt: at ?? T0 }]));

const turn = (s = steers()) => st({ kind: "turn", steers: s });
const held = (s = steers(), outcome: "completed" | "failed" = "completed") => st({ kind: "held", steers: s, outcome });
const background = (outcome: "completed" | "failed" = "completed") => st({ kind: "background", outcome });
const draining = (outcome: "completed" | "failed" = "completed", cliTurn = false) =>
  st({ kind: "draining", outcome, cliTurn });
const closed = st({ kind: "closed", reason: "interrupted" });

const ALL_EVENTS: ChannelEvent[] = [
  { type: "userTurn" },
  { type: "steer", uuid: "s" },
  { type: "lifecycle", uuid: "s", state: "completed" },
  { type: "init" },
  { type: "agentOutput" },
  { type: "result", isError: false },
  { type: "taskNotification" },
  { type: "graceExpired" },
  { type: "interruptTurn" },
  { type: "abort", reason: "interrupted" },
  { type: "streamEnd" },
  { type: "streamThrew", message: "x", aborted: false },
];

describe("query channel: open + predicates", () => {
  it("opens in a turn and writes running", () => {
    const t = openChannel();
    expect(t.state).toEqual(turn());
    expect(t.effects).toEqual([{ type: "setStatus", status: "running", message: WORKING }]);
  });

  it("turn/held take steers; turn/held/background take a user turn; only closed is closed", () => {
    const cases: Array<[ChannelState, boolean, boolean, boolean]> = [
      [turn(), true, true, false],
      [held(), true, true, false],
      [background(), false, true, false],
      [draining(), false, false, false],
      [closed, false, false, true],
    ];
    for (const [s, active, accepts, isC] of cases) {
      expect(isTurnActive(s)).toBe(active);
      expect(acceptsTurn(s)).toBe(accepts);
      expect(isClosed(s)).toBe(isC);
    }
  });
});

describe("query channel: closed drops every event", () => {
  for (const event of ALL_EVENTS) {
    it(`closed + ${event.type} → unchanged, no effects`, () => {
      expect(transition(closed, event, ctx())).toEqual({ state: closed, effects: [] });
    });
  }
});

describe("query channel: turn", () => {
  it("result without steers, no background → draining, completed, input ends, waiters released", () => {
    const t = transition(turn(), { type: "result", isError: false }, ctx());
    expect(t.state.phase).toEqual({ kind: "draining", outcome: "completed", cliTurn: false });
    expect(t.effects).toEqual([
      { type: "clearGrace" },
      { type: "setStatus", status: "completed" },
      { type: "endInput" },
      // the next queued message reaches runTurn (which waits visibly)
      { type: "releaseWaiters" },
    ]);
  });

  it("error result → draining(failed), failed status", () => {
    const t = transition(turn(), { type: "result", isError: true }, ctx());
    expect(t.state.phase).toEqual({ kind: "draining", outcome: "failed", cliTurn: false });
    expect(t.effects).toContainEqual({ type: "setStatus", status: "failed", message: FAILED });
  });

  it("result with background work → background, completed + background_work, waiters released", () => {
    const t = transition(turn(), { type: "result", isError: false }, ctx({ backgroundWork: true }));
    expect(t.state.phase).toEqual({ kind: "background", outcome: "completed" });
    expect(t.effects).toEqual([
      { type: "clearGrace" },
      { type: "setStatus", status: "completed" },
      { type: "setStatus", status: "background_work", message: BACKGROUND },
      { type: "releaseWaiters" },
    ]);
  });

  it("background phase takes a new user turn at once (a background shell never ends the query)", () => {
    const t = transition(background(), { type: "userTurn" }, ctx({ backgroundWork: true }));
    expect(t.state.phase).toEqual({ kind: "turn", steers: new Map() });
    expect(t.effects).toEqual([{ type: "clearGrace" }, { type: "setStatus", status: "running", message: WORKING }]);
  });

  it("■ with background tasks: interruptTurn → turn(interrupting); its result → background, interrupted", () => {
    const i = transition(turn(steers(["a", "queued"])), { type: "interruptTurn" }, ctx({ backgroundWork: true }));
    expect(i.state.phase).toEqual({ kind: "turn", steers: new Map(), interrupting: true });
    expect(i.effects).toEqual([{ type: "clearGrace" }]);
    expect(isTurnActive(i.state)).toBe(true);
    const r = transition(i.state, { type: "result", isError: true }, ctx({ backgroundWork: true }));
    expect(r.state.phase).toEqual({ kind: "background", outcome: "interrupted" });
    // no completed / background_work after an interrupt (illegal transitions)
    expect(r.effects.filter((e) => e.type === "setStatus")).toEqual([
      { type: "setStatus", status: "interrupted", message: INTERRUPTED },
    ]);
    expect(r.effects).toContainEqual({ type: "releaseWaiters" });
    // the next user message is a new turn on the same query
    expect(acceptsTurn(r.state)).toBe(true);
  });

  it("interrupting turn whose query ends → closed(interrupted), not an error", () => {
    const t = transition(st({ kind: "turn", steers: new Map(), interrupting: true }), { type: "streamEnd" }, ctx());
    expect(t.state.phase).toEqual({ kind: "closed", reason: "interrupted" });
    expect(t.effects.some((e) => e.type === "reportError")).toBe(false);
  });

  it("interruptTurn outside a turn changes nothing", () => {
    for (const s of [background(), draining()]) {
      expect(transition(s, { type: "interruptTurn" }, ctx())).toEqual({ state: s, effects: [] });
    }
  });

  it("failed result with background work keeps failed (no background_work)", () => {
    const t = transition(turn(), { type: "result", isError: true }, ctx({ backgroundWork: true }));
    expect(t.state.phase).toEqual({ kind: "background", outcome: "failed" });
    expect(t.effects.filter((e) => e.type === "setStatus")).toEqual([
      { type: "setStatus", status: "failed", message: FAILED },
    ]);
  });

  it("result with pending steers → held (no status), grace armed for pushed steers", () => {
    const s = steers(["a", "pushed", T0 - 1000]);
    const t = transition(turn(s), { type: "result", isError: false }, ctx());
    expect(t.state.phase).toEqual({ kind: "held", steers: s, outcome: "completed" });
    expect(t.effects).toEqual([{ type: "armGrace", delayMs: STEER_ACK_GRACE_MS - 1000 }]);
  });

  it("result held only by an acknowledged steer clears the grace", () => {
    const t = transition(turn(steers(["a", "queued"])), { type: "result", isError: false }, ctx());
    expect(t.state.phase.kind).toBe("held");
    expect(t.effects).toEqual([{ type: "clearGrace" }]);
  });

  it("steer → recorded as pushed, no effects", () => {
    const t = transition(turn(), { type: "steer", uuid: "a" }, ctx());
    expect(t.state).toEqual(turn(steers(["a", "pushed"])));
    expect(t.effects).toEqual([]);
  });

  it("lifecycle queued/started update progress; completed/cancelled remove; unknown uuid only marks lifecycleSeen", () => {
    let s = turn(steers(["a", "pushed"], ["b", "pushed"]));
    s = transition(s, { type: "lifecycle", uuid: "a", state: "queued" }, ctx()).state;
    s = transition(s, { type: "lifecycle", uuid: "b", state: "started" }, ctx()).state;
    expect(s).toEqual(st({ kind: "turn", steers: steers(["a", "queued"], ["b", "started"]) }, true));
    s = transition(s, { type: "lifecycle", uuid: "a", state: "completed" }, ctx()).state;
    s = transition(s, { type: "lifecycle", uuid: "b", state: "cancelled" }, ctx()).state;
    expect(s).toEqual(st({ kind: "turn", steers: steers() }, true));
    const u = transition(turn(), { type: "lifecycle", uuid: "zzz", state: "queued" }, ctx());
    expect(u).toEqual({ state: st({ kind: "turn", steers: steers() }, true), effects: [] });
  });

  it("userTurn / init / agentOutput / taskNotification / graceExpired are no-ops", () => {
    for (const event of [
      { type: "userTurn" },
      { type: "init" },
      { type: "agentOutput" },
      { type: "taskNotification" },
      { type: "graceExpired" },
    ] as ChannelEvent[]) {
      expect(transition(turn(), event, ctx())).toEqual({ state: turn(), effects: [] });
    }
  });

  it("stream end without a result → closed(error), visible failure", () => {
    const t = transition(turn(), { type: "streamEnd" }, ctx());
    expect(t.state.phase).toEqual({ kind: "closed", reason: "error" });
    expect(t.effects).toEqual([
      { type: "clearGrace" },
      { type: "reportError", message: ENDED_MID_TURN },
      { type: "setStatus", status: "failed", message: ENDED_MID_TURN },
      { type: "endInput" },
      { type: "releaseWaiters" },
    ]);
  });
});

describe("query channel: held", () => {
  it("last steer completes → turn ends (completed now written)", () => {
    const t = transition(held(steers(["a", "queued"])), { type: "lifecycle", uuid: "a", state: "completed" }, ctx());
    expect(t.state.phase).toEqual({ kind: "draining", outcome: "completed", cliTurn: false });
    expect(t.effects).toContainEqual({ type: "setStatus", status: "completed" });
    expect(t.effects).toContainEqual({ type: "endInput" });
  });

  it("held outcome is kept: a failed held turn ends failed", () => {
    const t = transition(held(steers(["a", "queued"]), "failed"), { type: "lifecycle", uuid: "a", state: "cancelled" }, ctx());
    expect(t.state.phase).toEqual({ kind: "draining", outcome: "failed", cliTurn: false });
  });

  it("a steer completes but another is pending → stays held, grace recomputed", () => {
    const t = transition(
      held(steers(["a", "queued"], ["b", "pushed", T0 - 500])),
      { type: "lifecycle", uuid: "a", state: "completed" },
      ctx()
    );
    expect(t.state.phase).toEqual({ kind: "held", steers: steers(["b", "pushed", T0 - 500]), outcome: "completed" });
    expect(t.effects).toEqual([{ type: "armGrace", delayMs: STEER_ACK_GRACE_MS - 500 }]);
  });

  it("queued ack → stays held, grace cleared (nothing unacknowledged)", () => {
    const t = transition(held(steers(["a", "pushed"])), { type: "lifecycle", uuid: "a", state: "queued" }, ctx());
    expect(t.state.phase).toEqual({ kind: "held", steers: steers(["a", "queued"]), outcome: "completed" });
    expect(t.effects).toEqual([{ type: "clearGrace" }]);
  });

  it("a steer starts a new turn → back to turn", () => {
    const t = transition(held(steers(["a", "queued"])), { type: "lifecycle", uuid: "a", state: "started" }, ctx());
    expect(t.state).toEqual(st({ kind: "turn", steers: steers(["a", "started"]) }, true));
    expect(t.effects).toEqual([{ type: "clearGrace" }]);
  });

  it("init without lifecycle receipts drops unacknowledged steers → turn", () => {
    const t = transition(held(steers(["a", "pushed"], ["b", "queued"])), { type: "init" }, ctx());
    expect(t.state).toEqual(turn(steers(["b", "queued"])));
    expect(t.effects).toEqual([{ type: "clearGrace" }]);
  });

  it("init with lifecycle receipts seen, or plain agent output → no-op", () => {
    const s = st({ kind: "held", steers: steers(["a", "pushed"]), outcome: "completed" }, true);
    expect(transition(s, { type: "init" }, ctx())).toEqual({ state: s, effects: [] });
    expect(transition(held(steers(["a", "pushed"])), { type: "agentOutput" }, ctx()).effects).toEqual([]);
  });

  it("steer → added, grace re-armed for the oldest pushed", () => {
    const t = transition(held(steers(["a", "pushed", T0 - 2000])), { type: "steer", uuid: "b" }, ctx());
    expect(t.state.phase).toEqual({
      kind: "held",
      steers: steers(["a", "pushed", T0 - 2000], ["b", "pushed", T0]),
      outcome: "completed",
    });
    expect(t.effects).toEqual([{ type: "armGrace", delayMs: STEER_ACK_GRACE_MS - 2000 }]);
  });

  it("grace expiry drops only expired pushed steers", () => {
    const s = held(steers(["old", "pushed", T0 - STEER_ACK_GRACE_MS], ["new", "pushed", T0 - 100]));
    const t = transition(s, { type: "graceExpired" }, ctx());
    expect(t.state.phase).toEqual({ kind: "held", steers: steers(["new", "pushed", T0 - 100]), outcome: "completed" });
    expect(t.effects).toEqual([{ type: "armGrace", delayMs: STEER_ACK_GRACE_MS - 100 }]);
  });

  it("grace expiry of the last steer ends the turn (to background if agents run)", () => {
    const s = held(steers(["a", "pushed", T0 - STEER_ACK_GRACE_MS]));
    expect(transition(s, { type: "graceExpired" }, ctx()).state.phase.kind).toBe("draining");
    expect(transition(s, { type: "graceExpired" }, ctx({ backgroundWork: true })).state.phase.kind).toBe("background");
  });

  it("another result while held updates the outcome, stays held", () => {
    const t = transition(held(steers(["a", "queued"])), { type: "result", isError: true }, ctx());
    expect(t.state.phase).toEqual({ kind: "held", steers: steers(["a", "queued"]), outcome: "failed" });
  });

  it("stream end while held → closed(error)", () => {
    expect(transition(held(steers(["a", "pushed"])), { type: "streamEnd" }, ctx()).state.phase).toEqual({
      kind: "closed",
      reason: "error",
    });
  });
});

describe("query channel: background", () => {
  it("user turn → turn, running", () => {
    const t = transition(background(), { type: "userTurn" }, ctx({ backgroundWork: true }));
    expect(t.state).toEqual(turn());
    expect(t.effects).toEqual([{ type: "clearGrace" }, { type: "setStatus", status: "running", message: WORKING }]);
  });

  it("last task notification → idle (completed) + report grace; no turn is assumed", () => {
    const t = transition(background(), { type: "taskNotification" }, ctx());
    expect(t.state).toEqual(background());
    expect(t.effects).toEqual([
      { type: "setStatus", status: "completed" },
      { type: "armGrace", delayMs: REPORT_GRACE_MS },
    ]);
    // interrupted / failed stay as they are
    expect(transition(background("failed"), { type: "taskNotification" }, ctx()).effects).toEqual([
      { type: "armGrace", delayMs: REPORT_GRACE_MS },
    ]);
  });

  it("no report turn within the grace → input ends (draining)", () => {
    const t = transition(background(), { type: "graceExpired" }, ctx());
    expect(t.state.phase).toEqual({ kind: "draining", outcome: "completed", cliTurn: false });
    expect(t.effects).toEqual([{ type: "endInput" }]);
    // a new background task meanwhile keeps the query open
    expect(transition(background(), { type: "graceExpired" }, ctx({ backgroundWork: true })).effects).toEqual([]);
  });

  it("a notification while other agents still run is a no-op", () => {
    expect(transition(background(), { type: "taskNotification" }, ctx({ backgroundWork: true })).effects).toEqual([]);
  });

  it("init / agent output → the CLI woke the main agent (running)", () => {
    for (const type of ["init", "agentOutput"] as const) {
      const t = transition(background(), { type }, ctx({ backgroundWork: true }));
      expect(t.state).toEqual(turn());
      expect(t.effects).toEqual([{ type: "clearGrace" }, { type: "setStatus", status: "running", message: REVIEWING }]);
    }
  });

  it("a result (untracked CLI turn) ends that turn", () => {
    expect(transition(background(), { type: "result", isError: false }, ctx()).state.phase.kind).toBe("draining");
  });

  it("steer / lifecycle are no-ops (grace only while background work remains)", () => {
    for (const event of [{ type: "steer", uuid: "a" }] as ChannelEvent[]) {
      expect(transition(background(), event, ctx())).toEqual({ state: background(), effects: [] });
    }
    expect(transition(background(), { type: "graceExpired" }, ctx({ backgroundWork: true }))).toEqual({
      state: background(),
      effects: [],
    });
    expect(transition(background(), { type: "lifecycle", uuid: "a", state: "queued" }, ctx()).effects).toEqual([]);
  });

  it("stream end → ready after a completed turn, failed stays failed", () => {
    expect(transition(background(), { type: "streamEnd" }, ctx()).effects).toContainEqual({
      type: "setStatus",
      status: "ready",
    });
    const f = transition(background("failed"), { type: "streamEnd" }, ctx());
    expect(f.state.phase).toEqual({ kind: "closed", reason: "finished" });
    expect(f.effects.some((e) => e.type === "setStatus")).toBe(false);
  });
});

describe("query channel: draining", () => {
  it("stream end → closed(finished): ready, waiters released", () => {
    const t = transition(draining(), { type: "streamEnd" }, ctx());
    expect(t.state.phase).toEqual({ kind: "closed", reason: "finished" });
    expect(t.effects).toEqual([
      { type: "clearGrace" },
      { type: "setStatus", status: "ready" },
      { type: "endInput" },
      { type: "releaseWaiters" },
    ]);
  });

  it("a failed turn's stream end writes no ready (the session stays failed)", () => {
    const t = transition(draining("failed"), { type: "streamEnd" }, ctx());
    expect(t.effects.some((e) => e.type === "setStatus")).toBe(false);
  });

  it("agent output / init after the result → the CLI's extra turn is running; its result ends it", () => {
    for (const type of ["init", "agentOutput"] as const) {
      const t = transition(draining(), { type }, ctx());
      expect(t.state.phase).toEqual({ kind: "draining", outcome: "completed", cliTurn: true });
      expect(t.effects).toEqual([{ type: "setStatus", status: "running", message: WORKING }]);
    }
    const again = transition(draining("completed", true), { type: "agentOutput" }, ctx());
    expect(again.effects).toEqual([]);
    const r = transition(draining("completed", true), { type: "result", isError: true }, ctx());
    expect(r.state.phase).toEqual({ kind: "draining", outcome: "failed", cliTurn: false });
    expect(r.effects).toEqual([{ type: "setStatus", status: "failed", message: FAILED }]);
  });

  it("user turn / steer / notification / grace are no-ops", () => {
    for (const event of [
      { type: "userTurn" },
      { type: "steer", uuid: "a" },
      { type: "taskNotification" },
      { type: "graceExpired" },
    ] as ChannelEvent[]) {
      expect(transition(draining(), event, ctx())).toEqual({ state: draining(), effects: [] });
    }
  });
});

describe("query channel: abort and stream errors (every live phase)", () => {
  const live = [turn(steers(["a", "pushed"])), held(steers(["a", "pushed"])), background(), draining()];

  it("abort → closed(reason): input ends, query aborted, waiters released — no status", () => {
    for (const s of live) {
      for (const reason of ["interrupted", "closed"] as const) {
        const t = transition(s, { type: "abort", reason }, ctx());
        expect(t.state.phase).toEqual({ kind: "closed", reason });
        expect(t.effects).toEqual([
          { type: "clearGrace" },
          { type: "endInput" },
          { type: "abortQuery" },
          { type: "releaseWaiters" },
        ]);
      }
    }
  });

  it("an abort-flavoured throw → closed(interrupted), interrupted status", () => {
    for (const s of live) {
      const t = transition(s, { type: "streamThrew", message: "aborted", aborted: true }, ctx());
      expect(t.state.phase).toEqual({ kind: "closed", reason: "interrupted" });
      expect(t.effects).toContainEqual({ type: "setStatus", status: "interrupted", message: INTERRUPTED });
    }
  });

  it("any other throw → closed(error): error activity + failed with the message", () => {
    for (const s of live) {
      const t = transition(s, { type: "streamThrew", message: "ECONNREFUSED", aborted: false }, ctx());
      expect(t.state.phase).toEqual({ kind: "closed", reason: "error" });
      expect(t.effects).toEqual([
        { type: "clearGrace" },
        { type: "reportError", message: "ECONNREFUSED" },
        { type: "setStatus", status: "failed", message: "ECONNREFUSED" },
        { type: "endInput" },
        { type: "releaseWaiters" },
      ]);
    }
  });
});

describe("query channel: whole lifecycles", () => {
  const run = (events: Array<[ChannelEvent, Partial<{ now: number; backgroundWork: boolean }>?]>) => {
    let { state, effects } = openChannel();
    const statuses = effects.flatMap((e) => (e.type === "setStatus" ? [e.status] : []));
    for (const [event, c] of events) {
      const t = transition(state, event, ctx(c));
      state = t.state;
      statuses.push(...t.effects.flatMap((e) => (e.type === "setStatus" ? [e.status] : [])));
    }
    return { state, statuses };
  };

  it("simple turn: running → completed → ready", () => {
    const r = run([[{ type: "init" }], [{ type: "agentOutput" }], [{ type: "result", isError: false }], [{ type: "streamEnd" }]]);
    expect(r.statuses).toEqual(["running", "completed", "ready"]);
  });

  it("failed turn: running → failed (never ready)", () => {
    const r = run([[{ type: "result", isError: true }], [{ type: "streamEnd" }]]);
    expect(r.statuses).toEqual(["running", "failed"]);
  });

  it("background agents → report turn → ready", () => {
    const r = run([
      [{ type: "result", isError: false }, { backgroundWork: true }],
      [{ type: "taskNotification" }],
      [{ type: "agentOutput" }],
      [{ type: "result", isError: false }],
      [{ type: "streamEnd" }],
    ]);
    expect(r.statuses).toEqual([
      "running",
      "completed",
      "background_work",
      "completed", // last task settled: idle until the CLI's report turn
      "running",
      "completed",
      "ready",
    ]);
  });

  it("background shell stopped by the user, no report turn → grace → input ends → ready", () => {
    const r = run([
      [{ type: "result", isError: false }, { backgroundWork: true }],
      [{ type: "taskNotification" }],
      [{ type: "graceExpired" }],
      [{ type: "streamEnd" }],
    ]);
    expect(r.statuses).toEqual(["running", "completed", "background_work", "completed", "ready"]);
    expect(r.state.phase).toEqual({ kind: "closed", reason: "finished" });
  });

  it("late steer: held across the first result, released by its receipt", () => {
    const r = run([
      [{ type: "steer", uuid: "a" }],
      [{ type: "result", isError: false }],
      [{ type: "lifecycle", uuid: "a", state: "queued" }],
      [{ type: "lifecycle", uuid: "a", state: "started" }],
      [{ type: "init" }],
      [{ type: "result", isError: false }],
      [{ type: "lifecycle", uuid: "a", state: "completed" }],
      [{ type: "streamEnd" }],
    ]);
    expect(r.statuses).toEqual(["running", "completed", "ready"]);
    expect(r.state.phase).toEqual({ kind: "closed", reason: "finished" });
  });
});
