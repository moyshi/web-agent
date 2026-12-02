/**
 * Tests: activity panel (D2/D3/D4/D10) — streaming merge (one card per
 * message), reducer upsert + replay safety, tab classification, filters,
 * persistence key.
 */

import { describe, it, expect } from "vitest";
import { mapSdkMessage, transcriptToActivities, type SdkMapperContext, type SdkMessageLike } from "@/agent/sdk-event-map";
import { parseTranscriptLines, withTranscriptLineMeta } from "@/agent/transcript-timestamps";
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
  buildChat,
  buildTabs,
  parseSlideAction,
  stepsSummary,
  thoughtText,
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
    const map = parseTranscriptLines(jsonl);
    expect([...map]).toEqual([
      ["u1", { timestamp: "2026-11-01T09:00:00.000Z" }],
      ["a1", { timestamp: "2026-11-01T09:00:03.000Z" }],
    ]);
    const stamped = withTranscriptLineMeta([{ uuid: "a1" }, { uuid: "zz" }, {}], map);
    expect(stamped).toEqual([{ uuid: "a1", timestamp: "2026-11-01T09:00:03.000Z" }, { uuid: "zz" }, {}]);
  });

  it("an API error reply is ONE red error line, live and rebuilt from the transcript", () => {
    const text = "Failed to authenticate: OAuth session expired and could not be refreshed";
    const reply: SdkMessageLike = {
      type: "assistant",
      error: "authentication_failed",
      message: { id: "m-err", model: "<synthetic>", content: [{ type: "text", text }] },
    };
    const result: SdkMessageLike = { type: "result", subtype: "success", is_error: true, result: text };

    // Live: the reply + the turn's error result (same text) → one line.
    const live = buildChat(acts([reply, result], ctx()));
    expect(live).toEqual([expect.objectContaining({ type: "notice", text, tone: "error" })]);

    // Rebuilt: the transcript has the reply only (no result lines).
    const rebuilt = buildChat(transcriptToActivities([{ ...reply, timestamp: "2026-12-01T06:29:12.024Z" }]));
    expect(rebuilt).toEqual([expect.objectContaining({ type: "notice", text, tone: "error" })]);
  });

  it("an error result with different text than the API error still shows its own line", () => {
    const c = ctx();
    const reply: SdkMessageLike = {
      type: "assistant",
      error: "rate_limit",
      message: { id: "m-rl", content: [{ type: "text", text: "Rate limited" }] },
    };
    const chat = buildChat(acts([reply, { type: "result", subtype: "error_max_turns", is_error: true, result: "Max turns" }], c));
    expect(chat.map((i) => i.type === "notice" && i.tone)).toEqual(["error", "error"]);
  });

  it("puts back the API error field getSessionMessages drops", () => {
    const jsonl = JSON.stringify({
      type: "assistant",
      uuid: "e1",
      timestamp: "2026-12-01T06:29:12.024Z",
      error: "authentication_failed",
      isApiErrorMessage: true,
    });
    const [msg] = withTranscriptLineMeta([{ uuid: "e1" } as { uuid: string; error?: unknown }], parseTranscriptLines(jsonl));
    expect(msg).toEqual({ uuid: "e1", timestamp: "2026-12-01T06:29:12.024Z", error: "authentication_failed" });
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
    const ids = (tab: string) => selectActivities(list, tab).map((x) => x.activityId);
    expect(ids(MAIN_TAB)).toEqual(["think", "tool", "interrupted"]);
    expect(ids(boxTabId("charts"))).toEqual(["boxThought", "boxTool"]);
    expect(ids(ALL_TAB)).toHaveLength(5);
    expect(activityAgent(list[2])).toBe("charts");
    expect(activityAgent(list[0])).toBe(MAIN_TAB);
  });

  it("the interrupt activity is a notice line in the chat (D10)", () => {
    const chat = buildChat(selectActivities(list, MAIN_TAB));
    expect(chat.find((c) => c.type === "notice")).toMatchObject({ text: "Execution Interrupted", tone: "muted" });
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

describe("chat view (Claude-chat panel)", () => {
  const a = (id: string, extra: Partial<ActivityPayload> = {}): ActivityPayload => ({
    activityId: id,
    timestamp: "t",
    kind: "event",
    title: id,
    status: "completed",
    ...extra,
  });

  it("user message → bubble, text → prose, a run of tools + thinking → one steps row", () => {
    const chat = buildChat([
      a("u", { rawEvent: { type: "user_message", text: "hello" } }),
      a("th", { rawEvent: { type: "thinking", text: "hmm" } }),
      a("t1", { kind: "tool", title: "Tool: Read", rawEvent: { type: "tool_result", tool: "Read" } }),
      a("t2", { kind: "tool", title: "Tool: Grep", status: "running", rawEvent: { type: "tool_use", tool: "Grep" } }),
      a("txt", { rawEvent: { type: "text", text: "**done**" } }),
      a("end", { kind: "session", rawEvent: { type: "result_success" } }),
    ]);
    expect(chat.map((c) => c.type)).toEqual(["user", "steps", "text"]);
    const steps = chat[1];
    expect(steps.type === "steps" && steps.steps.map((s) => s.activityId)).toEqual(["th", "t1", "t2"]);
    expect(steps.type === "steps" && steps.running).toBe(true);
    expect(chat[2]).toMatchObject({ text: "**done**", streaming: false });
  });

  it("think, tool, think, tool → one row; agent text starts a new row", () => {
    const tool = (id: string) => a(id, { kind: "tool", rawEvent: { type: "tool_use", tool: "Read" } });
    const think = (id: string) => a(id, { rawEvent: { type: "thinking", text: "hmm" } });
    const chat = buildChat([
      think("a"), tool("b"), think("c"), tool("d"),
      a("txt", { rawEvent: { type: "text", text: "ok" } }),
      think("e"), tool("f"),
    ]);
    expect(chat.map((c) => c.type)).toEqual(["steps", "text", "steps"]);
    expect(chat[0].type === "steps" && chat[0].steps.map((s) => s.activityId)).toEqual(["a", "b", "c", "d"]);
    expect(chat[0].type === "steps" && stepsSummary(chat[0].steps)).toBe("Thought 2× · used 2 tools · Read");
  });

  it("thinking: streams its full text; an omitted (empty) thought shows nothing", () => {
    const chat = buildChat([
      a("live", { status: "running", rawEvent: { type: "thinking_delta", text: "step one\nstep two" } }),
      a("omitted", { rawEvent: { type: "thinking", text: "" } }),
    ]);
    expect(chat).toHaveLength(1);
    const row = chat[0];
    expect(row.type === "steps" && row.running).toBe(true);
    expect(row.type === "steps" && row.steps.map((s) => thoughtText(s))).toEqual(["step one\nstep two"]);
  });

  it("streaming text uses the full text carried by the delta", () => {
    const chat = buildChat([a("d", { status: "running", description: "…tail", rawEvent: { type: "text_delta", text: "full text" } })]);
    expect(chat[0]).toMatchObject({ type: "text", text: "full text", streaming: true });
  });

  it("slide clicks are parsed into action + fields; box reports become notices", () => {
    expect(parseSlideAction('[Slide Action: save] (canvas 900x600) {"name":"x","empty":""}')).toEqual({
      action: "save",
      fields: [{ key: "name", value: "x" }],
    });
    expect(parseSlideAction("[Slide Action: go] (canvas 9x9) make it blue")).toEqual({
      action: "go",
      fields: [],
      text: "make it blue",
    });
    expect(parseSlideAction("plain text")).toBeNull();
    const chat = buildChat([a("r", { rawEvent: { type: "user_message", text: '[Box agent "charts" completed (box 10x10)]\n\nAll done' } })]);
    expect(chat[0]).toMatchObject({ type: "notice", text: 'Sub-agent "charts" completed', detail: "All done" });
  });

  it("steps summary names the tools", () => {
    const t = (n: string) => a(n, { kind: "tool", rawEvent: { type: "tool_use", tool: n } });
    expect(stepsSummary([t("Read")])).toBe("Used Read");
    expect(stepsSummary([t("Read"), t("mcp__canvas__run_js"), t("Read")])).toBe("Used 3 tools · Read, run_js");
    const th = a("th", { rawEvent: { type: "thinking" } });
    expect(stepsSummary([th])).toBe("Thought");
    expect(stepsSummary([th, t("Read")])).toBe("Thought · used Read");
  });

  it("transcript replay rebuilds the user's own messages, not meta lines", () => {
    const list = transcriptToActivities([
      { type: "user", message: { content: "make it blue" }, timestamp: "2026-01-01T00:00:00Z" },
      { type: "user", message: { content: "<system-reminder>x</system-reminder>" } },
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "z", content: "ok" }] } },
      { type: "user", isMeta: true, message: { content: "meta" } } as SdkMessageLike,
    ]);
    const users = list.filter((x) => (x.rawEvent as { type?: string }).type === "user_message");
    expect(users).toHaveLength(1);
    expect(users[0]).toMatchObject({ description: "make it blue", timestamp: "2026-01-01T00:00:00Z" });
  });
});

describe("thinking summaries option", () => {
  it("adaptive + summarized only for a model that supports adaptive thinking", async () => {
    const { thinkingOptions } = await import("@/agent/sdk-runner");
    const models = [
      { value: "default", supportsAdaptiveThinking: true },
      { value: "claude-haiku-4-5-20251001" },
    ] as unknown as Parameters<typeof thinkingOptions>[0];
    expect(thinkingOptions(models, undefined)).toEqual({ thinking: { type: "adaptive", display: "summarized" } });
    expect(thinkingOptions(models, "default")).toEqual({ thinking: { type: "adaptive", display: "summarized" } });
    expect(thinkingOptions(models, "claude-haiku-4-5-20251001")).toEqual({});
    expect(thinkingOptions(models, "unknown-model")).toEqual({});
    expect(thinkingOptions(undefined, undefined)).toEqual({});
  });
});
