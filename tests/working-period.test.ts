/**
 * Tests: server-recorded start of the MAIN agent's working period (D7 pill
 * timer survives a reload mid-turn) + the page-side selection logic.
 */

import fs from "fs";
import os from "os";
import path from "path";
import { describe, it, expect, afterEach } from "vitest";
import { Engine } from "@/agent/engine";
import { SessionStore } from "@/agent/session-store";
import { AgentSdkRunner, type SdkQueryFn } from "@/agent/sdk-runner";
import { withApiKey } from "./helpers/api-key-query";
import { PermissionBroker } from "@/agent/permission-broker";
import { createTestPermissionStore } from "@/agent/permission-store";
import { defaultCanvasWatcherManager } from "@/agent/canvas-watcher";
import { WorkingPeriods } from "@/agent/working-period";
import { selectWorkingSince } from "@/app/session/[id]/state/agent-status";
import { initialSessionState, sessionReducer } from "@/app/session/[id]/state/session-reducer";
import type { ServerEvent, SessionStatusPayload } from "@/protocol";

const tempDir = (prefix: string) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const tick = () => new Promise((r) => setTimeout(r, 10));

describe("WorkingPeriods", () => {
  it("starts on running and keeps the first start across repeated running", () => {
    const wp = new WorkingPeriods();
    const a = wp.observe("s", "running", 1_000);
    expect(a).toBe(new Date(1_000).toISOString());
    expect(wp.observe("s", "running", 5_000)).toBe(a);
    expect(wp.get("s")).toBe(a);
  });

  it("ends when the status leaves the working state", () => {
    for (const end of ["ready", "completed", "interrupted", "failed", "background_work"] as const) {
      const wp = new WorkingPeriods();
      wp.observe("s", "running", 1_000);
      expect(wp.observe("s", end, 2_000)).toBeUndefined();
      expect(wp.get("s")).toBeUndefined();
      // A new period starts fresh.
      expect(wp.observe("s", "running", 3_000)).toBe(new Date(3_000).toISOString());
    }
  });

  it("is per session", () => {
    const wp = new WorkingPeriods();
    wp.observe("a", "running", 1_000);
    expect(wp.get("b")).toBeUndefined();
  });
});

/** Scripted streaming query (same shape as the runner's steer tests). */
function scriptedQuery() {
  const inputs: Array<{ content: string; uuid?: string }> = [];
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
      for await (const m of params.prompt as AsyncIterable<any>) inputs.push({ content: m.message.content, uuid: m.uuid });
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

const INIT = { type: "system", subtype: "init", session_id: "sess-wp" };
const text = (t: string) => ({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: t }] } });
const RESULT = { type: "result", subtype: "success" };
const life = (command_uuid: string | undefined, state: string) => ({ type: "command_lifecycle", command_uuid, state });

function createHarness() {
  const workspace = tempDir("wa-wp-ws-");
  const store = new SessionStore();
  const perms = createTestPermissionStore(path.join(tempDir("wa-wp-"), "permissions.json"));
  const envelopes: ServerEvent[] = [];
  const s = scriptedQuery();
  let engineRef: Engine | undefined;
  const runner = new AgentSdkRunner({
    events: {
      emitActivity: (id, p) => engineRef?.emitActivity(id, p),
      setStatus: (id, st, m, model) => engineRef?.setStatus(id, st, m, model),
    },
    canvasTools: { execute: async () => "{}" },
    sessions: { getSession: () => ({ workspacePath: workspace }) },
    store: perms,
    broker: new PermissionBroker({ store: perms, emitRequest: () => {}, emitResolved: () => {} }),
    queryFn: withApiKey(s.queryFn),
  });
  const engine = new Engine(store, perms, runner);
  engineRef = engine;
  store.registerSession("sess-wp", { workspacePath: workspace });
  engine.subscribe("sess-wp", (e) => envelopes.push(e));
  const statuses = () =>
    envelopes.filter((e) => e.type === "session.status").map((e) => e.payload as SessionStatusPayload);
  return { engine, runner, workspace, s, statuses };
}

describe("Engine: main working period start (startedAt)", () => {
  let workspace: string | undefined;
  afterEach(() => {
    if (workspace) defaultCanvasWatcherManager.stop(workspace);
  });

  it("is set on running, kept across a steered second result, and cleared on completion", async () => {
    const h = createHarness();
    workspace = h.workspace;
    const first = h.engine.sendUserInput("sess-wp", "say hello");
    h.s.feed(INIT, text("HELLO"));
    await tick();

    const running = h.statuses().find((p) => p.nativeStatus === "running");
    expect(running?.startedAt).toBeDefined();
    const startedAt = running!.startedAt!;
    // A fresh page (reload mid-turn) learns it from the bootstrap.
    const boot = h.engine.createBootstrapEnvelope("sess-wp");
    expect(boot.payload.status.nativeStatus).toBe("running");
    expect(boot.payload.status.startedAt).toBe(startedAt);

    expect(h.engine.sendUserInput("sess-wp", "now say PINEAPPLE").mode).toBe("steered");
    await tick();
    const uuid = h.s.inputs[1].uuid;
    h.s.feed(RESULT); // first result held open by the pending steer
    await tick();
    h.s.feed(life(uuid, "queued"), life(uuid, "started"), INIT, text("PINEAPPLE"), RESULT);
    await tick();
    expect(h.engine.createBootstrapEnvelope("sess-wp").payload.status.startedAt).toBe(startedAt);

    h.s.feed(life(uuid, "completed"));
    await first.turn;
    const all = h.statuses();
    for (const p of all.filter((x) => x.nativeStatus === "running")) expect(p.startedAt).toBe(startedAt);
    expect(all.at(-1)!.nativeStatus).toBe("ready");
    expect(all.at(-1)!.startedAt).toBeUndefined();
    const after = h.engine.createBootstrapEnvelope("sess-wp");
    expect(after.payload.status.nativeStatus).toBe("ready");
    expect(after.payload.status.startedAt).toBeUndefined();
  });

  it("is cleared on interrupt", async () => {
    const h = createHarness();
    workspace = h.workspace;
    const first = h.engine.sendUserInput("sess-wp", "say hello");
    h.s.feed(INIT, text("HELLO"));
    await tick();
    expect(h.engine.createBootstrapEnvelope("sess-wp").payload.status.startedAt).toBeDefined();

    h.engine.interruptSession("sess-wp");
    await first.turn;
    const last = h.statuses().at(-1)!;
    expect(last.nativeStatus).toBe("interrupted");
    expect(last.startedAt).toBeUndefined();
    expect(h.engine.createBootstrapEnvelope("sess-wp").payload.status.startedAt).toBeUndefined();
  });
});

describe("selectWorkingSince (page)", () => {
  const iso = "2026-11-17T10:00:00.000Z";

  it("uses the server start when present", () => {
    expect(selectWorkingSince({ working: true, serverStartedAt: iso, localSince: 999 })).toBe(Date.parse(iso));
  });

  it("falls back to the local timestamp when the server sent none or garbage", () => {
    expect(selectWorkingSince({ working: true, serverStartedAt: undefined, localSince: 999 })).toBe(999);
    expect(selectWorkingSince({ working: true, serverStartedAt: "nope", localSince: 999 })).toBe(999);
  });

  it("is null when not working", () => {
    expect(selectWorkingSince({ working: false, serverStartedAt: iso, localSince: 999 })).toBeNull();
  });
});

describe("sessionReducer startedAt", () => {
  it("takes startedAt from bootstrap and status events; a status without one clears it", () => {
    let st = initialSessionState("s");
    st = sessionReducer(st, {
      type: "bootstrap",
      eventId: "e1",
      payload: {
        nativeSessionId: "s",
        workspacePath: "/w",
        tree: { root: { kind: "html", id: "r" } } as any,
        recentActivity: [],
        status: { nativeStatus: "running", startedAt: "2026-11-17T10:00:00.000Z" },
        approvals: [],
      },
    });
    expect(st.meta.startedAt).toBe("2026-11-17T10:00:00.000Z");
    st = sessionReducer(st, { type: "status", eventId: "e2", payload: { nativeStatus: "running", startedAt: "2026-11-17T10:00:00.000Z" } });
    expect(st.meta.startedAt).toBe("2026-11-17T10:00:00.000Z");
    st = sessionReducer(st, { type: "status", eventId: "e3", payload: { nativeStatus: "ready" } });
    expect(st.meta.startedAt).toBeUndefined();
  });
});
