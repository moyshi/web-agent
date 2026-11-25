/**
 * Tests: activity panel (D2/D3/D4/D10) — streaming merge (one card per
 * message), reducer upsert + replay safety, tab classification, filters,
 * persistence key.
 */

import { describe, it, expect } from "vitest";
import { mapSdkMessage, transcriptToActivities, type SdkMapperContext, type SdkMessageLike } from "@/agent/sdk-event-map";
import { parseTranscriptTimestamps, withTranscriptTimestamps } from "@/agent/transcript-timestamps";
import type { ActivityPayload, BoxStatePayload } from "@/protocol";
import {
  initialSessionState,
  sessionReducer,
  type SessionState,
} from "@/app/session/[id]/state/session-reducer";
import {
  ALL_TAB,
  MAIN_TAB,
  activityAgent,
  boxTabId,
  buildTabs,
  panelStorageKey,
  selectActivities,
} from "@/app/session/[id]/state/activity-view";

let seq = 0;
function ctx(): SdkMapperContext {
  return { nextActivityId: () => `act_${++seq}` };
}

function acts(msgs: SdkMessageLike[], c: SdkMapperContext): ActivityPayload[] {
  return msgs.flatMap((m) => mapSdkMessage(m, c)).flatMap((e) => (e.kind === "activity" ? [e.payload] : []));
}

const start = (id: string, parent: string | null = null): SdkMessageLike => ({
  type: "stream_event",
  parent_tool_use_id: parent,
  event: { type: "message_start", message: { id } },
});
const delta = (index: number, d: { thinking?: string; text?: string }, parent: string | null = null): SdkMessageLike => ({
  type: "stream_event",
  parent_tool_use_id: parent,
  event: { type: "content_block_delta", index, delta: d },
});

/** Feeds payloads through the session reducer like the SSE handler does. */
function reduce(payloads: ActivityPayload[], state: SessionState = initialSessionState("s")): SessionState {
  return payloads.reduce(
    (s, p, i) => sessionReducer(s, { type: "activity", eventId: `ev_${i}_${p.activityId}`, payload: p }),
    state
  );
}

describe("streaming merge (sdk-event-map)", () => {
  it("merges thinking/text deltas into one card per content block, carrying full text", () => {
    const c = ctx();
    const out = acts(
      [start("m1"), delta(0, { thinking: "Let " }), delta(0, { thinking: "me think" }), delta(1, { text: "Hi" }), delta(1, { text: " there" })],
      c
    );
    expect(out).toHaveLength(4);
    expect(new Set(out.map((a) => a.activityId)).size).toBe(2);
    expect(out[1].activityId).toBe(out[0].activityId);
    expect(out[1].description).toBe("Let me think");
    expect(out[3].description).toBe("Hi there");
    const state = reduce(out);
    expect(state.activities).toHaveLength(2);
    expect(state.activities[0].description).toBe("Let me think");
  });

  it("the final assistant message settles the streamed cards in place", () => {
    const c = ctx();
    const out = acts(
      [
        start("m1"),
        delta(0, { thinking: "plan" }),
        delta(1, { text: "Done" }),
        {
          type: "assistant",
          message: { id: "m1", content: [{ type: "thinking", thinking: "plan" }, { type: "text", text: "Done" }] },
        },
      ],
      c
    );
    const state = reduce(out);
    expect(state.activities).toHaveLength(2);
    expect(state.activities.map((a) => a.status)).toEqual(["completed", "completed"]);
    expect(state.activities[0].rawEvent).toMatchObject({ type: "thinking", text: "plan" });
  });

  it("the SDK splitting one API message into several assistant messages still claims in order", () => {
    const c = ctx();
    const out = acts(
      [
        start("m1"),
        delta(0, { thinking: "a" }),
        delta(1, { text: "b" }),
        { type: "assistant", message: { id: "m1", content: [{ type: "thinking", thinking: "a" }] } },
        { type: "assistant", message: { id: "m1", content: [{ type: "text", text: "b" }] } },
      ],
      c
    );
    expect(reduce(out).activities).toHaveLength(2);
  });

  it("interleaved streams (in-query sub-agent) never merge into each other", () => {
    const c = ctx();
    const out = acts(
      [start("m1"), delta(0, { text: "parent " }), start("m2", "task_1"), delta(0, { text: "child" }, "task_1"), delta(0, { text: "more" })],
      c
    );
    const state = reduce(out);
    expect(state.activities).toHaveLength(2);
    expect(state.activities[0].description).toBe("parent more");
    expect(state.activities[1].description).toBe("child");
  });

  it("tool_use and its tool_result share one card (running → completed/failed)", () => {
    const c = ctx();
    const out = acts(
      [
        start("m1"),
        { type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tu1", name: "Bash" } } },
        { type: "assistant", message: { id: "m1", content: [{ type: "tool_use", id: "tu1", name: "Bash", input: { command: "ls" } }] } },
        { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu1", is_error: true, content: "boom" }] } },
      ],
      c
    );
    expect(new Set(out.map((a) => a.activityId))).toEqual(new Set(["tool_tu1"]));
    const [card] = reduce(out).activities;
    expect(card.status).toBe("failed");
    expect(card.description).toBe("$ ls");
    expect(card.rawEvent).toMatchObject({ type: "tool_result", input: { command: "ls" }, output: "boom" });
  });

  it("transcript replay merges a tool_result into its tool card", () => {
    const out = transcriptToActivities([
      { type: "assistant", message: { content: [{ type: "tool_use", id: "x", name: "Read", input: { file_path: "a" } }] } },
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "x", content: "ok" }] } },
    ]);
    expect(out).toHaveLength(1);
    expect(out[0].status).toBe("completed");
  });
});

describe("history card timestamps (transcript replay)", () => {
  it("rebuilt cards carry each transcript message's own time, not the replay time", () => {
    const out = transcriptToActivities([
      { type: "assistant", timestamp: "2026-11-01T10:00:00.000Z", message: { content: [{ type: "text", text: "hi" }] } },
      {
        type: "assistant",
        timestamp: "2026-11-01T10:00:05.000Z",
        message: { content: [{ type: "tool_use", id: "t", name: "Bash", input: { command: "ls" } }] },
      },
      // the result keeps the tool card's (call) time
      { type: "user", timestamp: "2026-11-01T10:00:09.000Z", message: { content: [{ type: "tool_result", tool_use_id: "t", content: "ok" }] } },
      { type: "result", subtype: "success", timestamp: "2026-11-01T10:00:10.000Z", result: "done" },
    ]);
    expect(out.map((a) => a.timestamp)).toEqual([
      "2026-11-01T10:00:00.000Z",
      "2026-11-01T10:00:05.000Z",
      "2026-11-01T10:00:10.000Z",
    ]);
  });

  it("live messages (no timestamp) keep the current time", () => {
    const before = Date.now();
    const [card] = acts([{ type: "assistant", message: { content: [{ type: "text", text: "hi" }] } }], ctx());
    expect(Date.parse(card.timestamp)).toBeGreaterThanOrEqual(before);
  });

  it("parses uuid → timestamp from the session JSONL and stamps messages by uuid", () => {
    const jsonl = [
      JSON.stringify({ type: "user", uuid: "u1", timestamp: "2026-11-01T09:00:00.000Z" }),
      "{not json",
      JSON.stringify({ type: "summary", summary: "x" }),
      JSON.stringify({ type: "assistant", uuid: "a1", timestamp: "2026-11-01T09:00:03.000Z" }),
      "",
    ].join("\r\n");
    const map = parseTranscriptTimestamps(jsonl);
    expect([...map]).toEqual([
      ["u1", "2026-11-01T09:00:00.000Z"],
      ["a1", "2026-11-01T09:00:03.000Z"],
    ]);
    const stamped = withTranscriptTimestamps([{ uuid: "a1" }, { uuid: "zz" }, {}], map);
    expect(stamped).toEqual([{ uuid: "a1", timestamp: "2026-11-01T09:00:03.000Z" }, { uuid: "zz" }, {}]);
  });
});

describe("session reducer replay safety", () => {
  it("drops a replayed envelope (same eventId) so a stale delta never reverts a settled card", () => {
    const running: ActivityPayload = { activityId: "a", timestamp: "t", kind: "event", title: "x", description: "par", status: "running" };
    const done: ActivityPayload = { ...running, description: "partial done", status: "completed" };
    let s = sessionReducer(initialSessionState("s"), { type: "activity", eventId: "e1", payload: running });
    s = sessionReducer(s, { type: "activity", eventId: "e2", payload: done });
    s = sessionReducer(s, { type: "activity", eventId: "e1", payload: running });
    expect(s.activities).toHaveLength(1);
    expect(s.activities[0].status).toBe("completed");
  });
});

describe("activity view (tabs, filters)", () => {
  const a = (id: string, extra: Partial<ActivityPayload> = {}): ActivityPayload => ({
    activityId: id,
    timestamp: "t",
    kind: "event",
    title: id,
    ...extra,
  });
  const list: ActivityPayload[] = [
    a("think", { rawEvent: { type: "thinking" } }),
    a("tool", { kind: "tool" }),
    a("boxThought", { box: "charts", rawEvent: { type: "text" } }),
    a("boxTool", { box: "charts", kind: "tool" }),
    a("interrupted", { kind: "session", title: "Execution Interrupted" }),
  ];

  it("box activity is only in its own tab and All, never Main (D4)", () => {
    const ids = (tab: string) => selectActivities(list, tab, "all").map((x) => x.activityId);
    expect(ids(MAIN_TAB)).toEqual(["think", "tool", "interrupted"]);
    expect(ids(boxTabId("charts"))).toEqual(["boxThought", "boxTool"]);
    expect(ids(ALL_TAB)).toHaveLength(5);
    expect(activityAgent(list[2])).toBe("charts");
    expect(activityAgent(list[0])).toBe(MAIN_TAB);
  });

  it("filter chips: thoughts / tools", () => {
    expect(selectActivities(list, ALL_TAB, "thoughts").map((x) => x.activityId)).toEqual(["think", "boxThought"]);
    expect(selectActivities(list, ALL_TAB, "tools").map((x) => x.activityId)).toEqual(["tool", "boxTool"]);
  });

  it("the interrupt activity is a plain card (D10)", () => {
    expect(selectActivities(list, MAIN_TAB, "all").some((x) => x.title === "Execution Interrupted")).toBe(true);
  });

  it("tabs: Main | boxes | All with working dots from status / box.state", () => {
    const boxes = [
      { box: "charts", ended: false },
      { box: "old", ended: true },
    ] as unknown as BoxStatePayload[];
    const tabs = buildTabs(list, boxes, false);
    expect(tabs.map((t) => t.id)).toEqual([MAIN_TAB, boxTabId("charts"), boxTabId("old"), ALL_TAB]);
    expect(tabs.map((t) => t.working)).toEqual([false, true, false, true]);
    expect(buildTabs([], [], true).map((t) => [t.id, t.working])).toEqual([
      [MAIN_TAB, true],
      [ALL_TAB, true],
    ]);
  });

  it("a box seen only through its activity still gets a tab", () => {
    expect(buildTabs(list, [], false).map((t) => t.label)).toEqual(["Main", "charts", "All"]);
  });

  it("persistence key is per session", () => {
    expect(panelStorageKey("abc")).toBe("activityPanel.open.abc");
    expect(panelStorageKey("abc")).not.toBe(panelStorageKey("def"));
  });
});
