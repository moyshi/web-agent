/**
 * Tests: SDK event mapper + activity reconstruction (live canvas: the canvas itself is read from disk, never replayed)
 */

import { describe, it, expect } from "vitest";
import {
  mapSdkMessage,
  transcriptToActivities,
  type SdkMapperContext,
} from "@/agent/sdk-event-map";
import {
  reconstructActivities,
  REPLAY_ACTIVITY_CAP,
  type TranscriptMessage,
} from "@/agent/canvas-replay";

let seq = 0;
function ctx(): SdkMapperContext {
  return {
    nextActivityId: () => `act_${++seq}`,
    model: "test-model",
  };
}

function assistantMessage(content: unknown[]): TranscriptMessage {
  return {
    type: "assistant",
    parent_agent_id: null,
    parent_tool_use_id: null,
    message: { role: "assistant", content },
  };
}

function userResult(content: unknown[], toolUseId: string): TranscriptMessage {
  return {
    type: "user",
    parent_agent_id: null,
    parent_tool_use_id: null,
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: toolUseId, content }],
    },
  };
}

describe("mapSdkMessage", () => {
  it("captures the SDK session id from system init", () => {
    const emissions = mapSdkMessage(
      { type: "system", subtype: "init", session_id: "11111111-2222-3333-4444-555555555555" },
      ctx()
    );
    expect(emissions).toHaveLength(1);
    expect(emissions[0]).toEqual({
      kind: "session_id",
      sessionId: "11111111-2222-3333-4444-555555555555",
    });
  });

  it("maps assistant thinking, text and tool_use blocks to activities", () => {
    const emissions = mapSdkMessage(
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "let me plan" },
            { type: "text", text: "Here is the plan" },
            { type: "tool_use", id: "t1", name: "Read", input: { file_path: "a.ts" } },
            {
              type: "tool_use",
              id: "t2",
              name: "mcp__canvas__render_slide",
              input: { html: "<div/>" },
            },
          ],
        },
      },
      ctx()
    );
    expect(emissions).toHaveLength(4);
    expect(emissions.every((e) => e.kind === "activity")).toBe(true);
    const acts = emissions.map((e) => (e as any).payload);
    expect(acts[0].rawEvent.type).toBe("thinking");
    expect(acts[1].rawEvent.type).toBe("text");
    expect(acts[2].kind).toBe("tool");
    expect(acts[2].rawEvent.tool).toBe("Read");
    // canvas tool names are stripped of the mcp__canvas__ prefix for display
    expect(acts[3].title).toBe("Tool: render_slide");
    expect(acts[3].status).toBe("running");
  });

  it("maps tool_result blocks with error status", () => {
    const emissions = mapSdkMessage(
      {
        type: "user",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "t1", is_error: true, content: "boom" }],
        },
      },
      ctx()
    );
    expect(emissions).toHaveLength(1);
    const act = (emissions[0] as any).payload;
    expect(act.status).toBe("failed");
    expect(act.rawEvent.tool_use_id).toBe("t1");
  });

  it("maps stream_event thinking/text deltas", () => {
    const emissions = mapSdkMessage(
      {
        type: "stream_event",
        event: {
          type: "content_block_delta",
          delta: { type: "thinking_delta", thinking: "partial…" },
        },
      },
      ctx()
    );
    expect(emissions).toHaveLength(1);
    const act = (emissions[0] as any).payload;
    expect(act.rawEvent.type).toBe("thinking_delta");
    expect(act.status).toBe("running");
  });

  it("maps result success to a completed activity and status", () => {
    const emissions = mapSdkMessage(
      { type: "result", subtype: "success", duration_ms: 1234, total_cost_usd: 0.02 },
      ctx()
    );
    expect(emissions).toHaveLength(2);
    expect((emissions[0] as any).payload.kind).toBe("session");
    expect((emissions[1] as any).payload.nativeStatus).toBe("completed");
  });

  it("maps result error to an error activity and failed status", () => {
    const emissions = mapSdkMessage(
      { type: "result", subtype: "error", is_error: true, result: "proxy down" },
      ctx()
    );
    expect(emissions).toHaveLength(2);
    expect((emissions[0] as any).payload.kind).toBe("error");
    expect((emissions[1] as any).payload.nativeStatus).toBe("failed");
  });

  it("transcriptToActivities settles running entries", () => {
    const activities = transcriptToActivities([
      {
        type: "assistant",
        message: { content: [{ type: "tool_use", name: "Bash", input: { command: "ls" } }] },
      } as never,
    ]);
    expect(activities).toHaveLength(1);
    expect(activities[0].status).toBe("completed");
  });
});

describe("reconstructActivities (canvas-replay, activity-only)", () => {
  it("rebuilds overlay activity from the transcript and never builds a canvas", () => {
    const messages: TranscriptMessage[] = [
      assistantMessage([{ type: "text", text: "hello" }]),
      assistantMessage([
        { type: "tool_use", name: "mcp__canvas__render_slide", input: { html: "<div id='legacy'/>" } },
      ]),
      userResult(["ok"], "t1"),
    ];
    const result = reconstructActivities(messages);
    expect(result.sawTranscript).toBe(true);
    expect(result.activities.length).toBe(3);
    expect(result.activities.every((a) => a.status !== "running")).toBe(true);
    // the canvas walker is gone: no canvasNode / patchOps on the result
    expect(Object.keys(result).sort()).toEqual(["activities", "sawTranscript"]);
  });

  it("caps reconstruction at the last REPLAY_ACTIVITY_CAP entries", () => {
    const messages: TranscriptMessage[] = Array.from({ length: REPLAY_ACTIVITY_CAP + 50 }, (_, i) =>
      assistantMessage([{ type: "text", text: `msg ${i}` }])
    );
    const result = reconstructActivities(messages);
    expect(result.activities).toHaveLength(REPLAY_ACTIVITY_CAP);
    expect(result.activities.at(-1)?.description).toBe(`msg ${REPLAY_ACTIVITY_CAP + 49}`);
  });

  it("empty transcript → no activity", () => {
    expect(reconstructActivities([])).toEqual({ activities: [], sawTranscript: false });
  });
});