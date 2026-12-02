/**
 * Agent Layer: SDK Event Mapper
 *
 * Pure functions: SDK query messages → activity payloads (+ the transcript
 * start). No status: the channel machine (query-channel.ts) owns every main
 * status. No adapter or IO dependencies — fully unit-tested with fixtures.
 *
 * Also exposes `transcriptToActivities` used by canvas-replay to rebuild the
 * overlay Stream history from the SDK transcript (user decision C2).
 */

import type { ActivityPayload } from "@/protocol";

export type SdkEmission =
  | { kind: "session_id"; sessionId: string }
  | { kind: "activity"; payload: ActivityPayload };

export interface SdkMapperContext {
  /** Returns a unique activity id for each emission. */
  nextActivityId: () => string;
}

/** Minimal structural shapes of the Anthropic messages the SDK delivers. */
export interface ContentBlockLike {
  type: string;
  text?: string;
  thinking?: string;
  id?: string;
  name?: string;
  input?: unknown;
  content?: unknown;
  is_error?: boolean;
  tool_use_id?: string;
}

export interface SdkMessageLike {
  type: string;
  subtype?: string;
  session_id?: string;
  parent_tool_use_id?: string | null;
  message?: {
    role?: string;
    content?: ContentBlockLike[] | string;
    usage?: unknown;
    model?: string;
    id?: string;
  };
  event?: {
    type: string;
    index?: number;
    message?: { id?: string };
    content_block?: { type?: string; id?: string; name?: string };
    delta?: { type?: string; text?: string; thinking?: string };
  };
  error?: unknown;
  duration_ms?: number;
  total_cost_usd?: number;
  result?: string;
  is_error?: boolean;
  /**
   * Transcript messages only: the JSONL line's time. Cards first created
   * from this message take it; live messages have none (→ current time).
   */
  timestamp?: string;
}

function shortId(): string {
  return Math.random().toString(36).slice(2, 8);
}

function snippet(value: unknown, max = 400): string {
  const text = typeof value === "string" ? value : JSON.stringify(value) ?? "";
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function toolLabel(toolName: string): string {
  return toolName.replace(/^mcp__canvas__/, "").replace(/^mcp__/, "mcp:");
}

/** Last `max` chars of a growing stream (the live card shows the tail). */
function tail(text: string, max: number): string {
  return text.length > max ? `…${text.slice(-max)}` : text;
}

// ------------------------------------------------------------ merge state
//
// One card per message: every emission for the same content block / tool
// call reuses ONE activityId and carries the FULL current state (not a
// fragment), so downstream upserts (ActivityLog, session reducer) just
// replace the card in place and an SSE replay can never corrupt it.
//
//  - thinking/text stream deltas: id per (message id, block index); the
//    accumulated text so far is re-emitted on every delta.
//  - the final `assistant` message: each thinking/text block claims the
//    first unclaimed streamed block of the same kind in that message id
//    (the SDK may split one API message into several assistant messages).
//  - tool_use (stream content_block_start or assistant) and its later
//    tool_result share `tool_<tool_use_id>`.
// The state lives per mapper context (one per query / transcript replay).

type TextKind = "thinking" | "text";

interface StreamBlock {
  activityId: string;
  kind: TextKind;
  text: string;
  timestamp: string;
  claimed: boolean;
}

interface ToolEntry {
  activityId: string;
  name: string;
  input: unknown;
  timestamp: string;
}

interface StreamCursor {
  messageId?: string;
  /** Current message: block index → streamed block. */
  blocks: Map<number, StreamBlock>;
}

interface MergeState {
  /**
   * Per stream (parent_tool_use_id; "" = the top-level agent): in-query
   * sub-agents stream interleaved with the parent, each with its own
   * current message.
   */
  cursors: Map<string, StreamCursor>;
  /** message id → its streamed blocks, in stream order (last few messages only). */
  byMessage: Map<string, StreamBlock[]>;
  tools: Map<string, ToolEntry>;
  /** Text of the last API error line of this turn (the turn's error result repeats it). */
  lastApiError?: string;
}

const KEPT_MESSAGES = 8;
const KEPT_TOOLS = 200;
const mergeStates = new WeakMap<SdkMapperContext, MergeState>();

function mergeState(ctx: SdkMapperContext): MergeState {
  let s = mergeStates.get(ctx);
  if (!s) {
    s = { cursors: new Map(), byMessage: new Map(), tools: new Map() };
    mergeStates.set(ctx, s);
  }
  return s;
}

function rememberBlock(s: MergeState, messageId: string, block: StreamBlock): void {
  let list = s.byMessage.get(messageId);
  if (!list) {
    list = [];
    s.byMessage.set(messageId, list);
    while (s.byMessage.size > KEPT_MESSAGES) {
      const oldest = s.byMessage.keys().next().value;
      if (oldest === undefined) break;
      s.byMessage.delete(oldest);
    }
  }
  list.push(block);
}

function rememberTool(s: MergeState, toolUseId: string, entry: ToolEntry): void {
  s.tools.set(toolUseId, entry);
  while (s.tools.size > KEPT_TOOLS) {
    const oldest = s.tools.keys().next().value;
    if (oldest === undefined) break;
    s.tools.delete(oldest);
  }
}

function toolActivityId(ctx: SdkMapperContext, toolUseId?: string): string {
  return toolUseId ? `tool_${toolUseId}` : ctx.nextActivityId();
}

function toolPayload(entry: ToolEntry): ActivityPayload {
  return {
    activityId: entry.activityId,
    timestamp: entry.timestamp,
    kind: "tool",
    title: `Tool: ${toolLabel(entry.name)}`,
    description: describeToolInput(entry.input),
    status: "running",
    rawEvent: { type: "tool_use", tool: entry.name, input: entry.input },
  };
}

function streamPayload(block: StreamBlock): ActivityPayload {
  const thinking = block.kind === "thinking";
  return {
    activityId: block.activityId,
    timestamp: block.timestamp,
    kind: "event",
    title: thinking ? "Thinking…" : "Assistant",
    description: tail(block.text, thinking ? 600 : 1000),
    status: "running",
    // Deltas carry the full text so far (the chat panel shows it whole).
    rawEvent: { type: thinking ? "thinking_delta" : "text_delta", chars: block.text.length, text: block.text },
  };
}

/**
 * The user's own message to the main agent as an activity (a chat bubble in
 * the Activity panel). Emitted live when a turn starts (the SDK does not
 * echo streaming input) and rebuilt from the transcript's user lines.
 */
export function userMessageActivity(activityId: string, text: string, timestamp: string): ActivityPayload {
  return {
    activityId,
    timestamp,
    kind: "event",
    title: `You: ${snippet(text, 80)}`,
    description: text,
    status: "completed",
    rawEvent: { type: "user_message", text },
  };
}

/** A steer's card id, derived from the uuid stamped on the pushed message (= the CLI's command uuid). */
export function steerActivityId(uuid: string): string {
  return `steer_${uuid}`;
}

/**
 * The user's message steered into a running turn (D5). `waiting`: Claude
 * Code has not taken it yet (it holds it until the running tool ends).
 * Emitted live by the runner and rebuilt from the transcript's queue
 * records, under the same id.
 */
export function steerActivity(uuid: string, text: string, timestamp: string, waiting: boolean): ActivityPayload {
  return {
    activityId: steerActivityId(uuid),
    timestamp,
    kind: "event",
    title: `You (steered): ${text.length > 80 ? `${text.slice(0, 80)}…` : text}`,
    description: text,
    status: "completed",
    rawEvent: { type: "user_steer", text },
    waiting,
  };
}

/**
 * The text a transcript `user` line holds when it is the user's own input:
 * a string, or text blocks without tool results. Meta lines (system
 * reminders, command wrappers, compaction summaries) start with "<" or are
 * flagged isMeta / isCompactSummary → null.
 */
export function transcriptUserText(msg: SdkMessageLike): string | null {
  if (msg.type !== "user" || msg.parent_tool_use_id) return null;
  const flags = msg as { isMeta?: boolean; isCompactSummary?: boolean; isSynthetic?: boolean };
  if (flags.isMeta || flags.isCompactSummary || flags.isSynthetic) return null;
  const content = msg.message?.content;
  let text = "";
  if (typeof content === "string") text = content;
  else if (Array.isArray(content)) {
    if (content.some((b) => b.type === "tool_result")) return null;
    text = content
      .filter((b) => b.type === "text" && typeof b.text === "string")
      .map((b) => b.text)
      .join("\n");
  }
  text = text.trim();
  if (!text || text.startsWith("<")) return null;
  return text;
}

/**
 * A `result` that ended its turn in error: `is_error`, or any subtype but
 * "success" (error, error_max_turns, error_during_execution, …).
 */
export function isErrorResult(msg: { subtype?: string; is_error?: boolean }): boolean {
  return Boolean(msg.is_error) || (msg.subtype !== undefined && msg.subtype !== "success");
}

/**
 * Maps a single message from the SDK query stream into zero or more emissions.
 */
export function mapSdkMessage(msg: SdkMessageLike, ctx: SdkMapperContext): SdkEmission[] {
  const out: SdkEmission[] = [];
  const now = (): string => msg.timestamp ?? new Date().toISOString();

  switch (msg.type) {
    case "system": {
      if (msg.subtype === "init" && msg.session_id) {
        out.push({ kind: "session_id", sessionId: msg.session_id });
      }
      break;
    }

    case "stream_event": {
      const ev = msg.event;
      if (!ev) break;
      const s = mergeState(ctx);
      const streamKey = msg.parent_tool_use_id ?? "";
      let cursor = s.cursors.get(streamKey);
      if (!cursor) {
        cursor = { blocks: new Map() };
        s.cursors.set(streamKey, cursor);
      }
      if (ev.type === "message_start") {
        cursor.messageId = ev.message?.id ?? `msg_${ctx.nextActivityId()}`;
        cursor.blocks = new Map();
      } else if (ev.type === "content_block_start" && ev.content_block) {
        const cb = ev.content_block;
        if (cb.type === "tool_use" && cb.id) {
          // Early "Tool: X" card (input arrives with the assistant message).
          const entry: ToolEntry = {
            activityId: toolActivityId(ctx, cb.id),
            name: cb.name || "tool",
            input: undefined,
            timestamp: now(),
          };
          rememberTool(s, cb.id, entry);
          out.push({ kind: "activity", payload: toolPayload(entry) });
        }
      } else if (ev.type === "content_block_delta" && ev.delta) {
        const fragment = ev.delta.thinking ?? ev.delta.text;
        if (!fragment) break;
        const kind: TextKind = ev.delta.thinking ? "thinking" : "text";
        const index = ev.index ?? -1;
        let block = cursor.blocks.get(index);
        if (!block || block.kind !== kind) {
          block = {
            activityId:
              cursor.messageId && index >= 0 && !cursor.blocks.has(index)
                ? `blk_${cursor.messageId}_${index}`
                : ctx.nextActivityId(),
            kind,
            text: "",
            timestamp: now(),
            claimed: false,
          };
          cursor.blocks.set(index, block);
          rememberBlock(s, cursor.messageId ?? "", block);
        }
        block.text += fragment;
        out.push({ kind: "activity", payload: streamPayload(block) });
      }
      break;
    }

    case "assistant": {
      const content = msg.message?.content;
      const blocks: ContentBlockLike[] = Array.isArray(content) ? content : [];
      const s = mergeState(ctx);
      const streamed = s.byMessage.get(msg.message?.id ?? "") ?? [];
      const claim = (kind: TextKind): StreamBlock | undefined => {
        const hit = streamed.find((b) => !b.claimed && b.kind === kind);
        if (hit) hit.claimed = true;
        return hit;
      };
      // An API error the SDK reports as an assistant message (error:
      // "authentication_failed", "rate_limit", …).
      const apiError = typeof msg.error === "string" && msg.error ? msg.error : undefined;
      for (const block of blocks) {
        if (block.type === "thinking" && block.thinking) {
          const live = claim("thinking");
          out.push({
            kind: "activity",
            payload: {
              activityId: live?.activityId ?? ctx.nextActivityId(),
              timestamp: live?.timestamp ?? now(),
              kind: "event",
              title: "Thinking",
              description: snippet(block.thinking, 600),
              status: "completed",
              rawEvent: { type: "thinking", text: block.thinking },
            },
          });
        } else if (block.type === "text" && block.text && apiError) {
          // The SDK's own error reply ("Failed to authenticate: …"): a red
          // error line, live and in the transcript-rebuilt history alike.
          const live = claim("text");
          s.lastApiError = block.text;
          out.push({
            kind: "activity",
            payload: {
              activityId: live?.activityId ?? ctx.nextActivityId(),
              timestamp: live?.timestamp ?? now(),
              kind: "error",
              title: snippet(block.text, 300),
              description: block.text,
              status: "failed",
              rawEvent: { type: "api_error", error: apiError, text: block.text },
            },
          });
        } else if (block.type === "text" && block.text) {
          const live = claim("text");
          out.push({
            kind: "activity",
            payload: {
              activityId: live?.activityId ?? ctx.nextActivityId(),
              timestamp: live?.timestamp ?? now(),
              kind: "event",
              title: "Assistant",
              description: snippet(block.text, 1200),
              status: "completed",
              rawEvent: { type: "text", text: block.text },
            },
          });
        } else if (block.type === "tool_use") {
          const name = block.name || "tool";
          const known = block.id ? s.tools.get(block.id) : undefined;
          const entry: ToolEntry = {
            activityId: known?.activityId ?? toolActivityId(ctx, block.id),
            name,
            input: block.input,
            timestamp: known?.timestamp ?? now(),
          };
          if (block.id) rememberTool(s, block.id, entry);
          out.push({ kind: "activity", payload: toolPayload(entry) });
        }
      }
      break;
    }

    case "user": {
      const content = msg.message?.content;
      const blocks: ContentBlockLike[] = Array.isArray(content) ? content : [];
      const s = mergeState(ctx);
      for (const block of blocks) {
        if (block.type !== "tool_result") continue;
        const tool = block.tool_use_id ? s.tools.get(block.tool_use_id) : undefined;
        if (tool) {
          // Same card as the tool call: running → completed / failed.
          s.tools.delete(block.tool_use_id!);
          out.push({
            kind: "activity",
            payload: {
              ...toolPayload(tool),
              status: block.is_error ? "failed" : "completed",
              rawEvent: {
                type: "tool_result",
                tool: tool.name,
                input: tool.input,
                tool_use_id: block.tool_use_id,
                is_error: Boolean(block.is_error),
                output: block.content,
              },
            },
          });
        } else {
          out.push({
            kind: "activity",
            payload: {
              activityId: ctx.nextActivityId(),
              timestamp: now(),
              kind: "tool",
              title: "Tool result",
              description: snippet(block.content, 600),
              status: block.is_error ? "failed" : "completed",
              rawEvent: {
                type: "tool_result",
                tool_use_id: block.tool_use_id,
                is_error: Boolean(block.is_error),
                output: block.content,
              },
            },
          });
        }
      }
      break;
    }

    case "result": {
      const s = mergeState(ctx);
      const apiError = s.lastApiError;
      s.lastApiError = undefined;
      // Same text as the API error line already shown: no second red line.
      if (isErrorResult(msg) && apiError !== undefined && msg.result === apiError) break;
      if (isErrorResult(msg)) {
        out.push({
          kind: "activity",
          payload: {
            activityId: ctx.nextActivityId(),
            timestamp: now(),
            kind: "error",
            title: "Turn failed",
            description: snippet(msg.result ?? msg.error ?? "Unknown SDK error", 800),
            status: "failed",
            rawEvent: { type: "result_error", error: msg.error ?? msg.result },
          },
        });
      } else {
        out.push({
          kind: "activity",
          payload: {
            activityId: ctx.nextActivityId(),
            timestamp: now(),
            kind: "session",
            title: "Turn completed",
            description: msg.result ? snippet(msg.result, 400) : undefined,
            status: "completed",
            rawEvent: {
              type: "result_success",
              durationMs: msg.duration_ms,
              costUsd: msg.total_cost_usd,
            },
          },
        });
      }
      break;
    }

    default:
      break;
  }

  return out;
}

function describeToolInput(input: unknown): string {
  if (!input || typeof input !== "object") return "";
  const args = input as Record<string, unknown>;
  if (typeof args.command === "string") return `$ ${args.command}`;
  if (typeof args.file_path === "string") return args.file_path;
  if (typeof args.path === "string") return args.path;
  if (typeof args.pattern === "string") return `pattern: ${args.pattern}`;
  if (typeof args.html === "string") return `(slide html, ${args.html.length} chars)`;
  if (typeof args.target === "string") return `patch → ${args.target}`;
  return snippet(args, 200);
}

/** Pseudo transcript message: a queued user message placed among the real ones (canvas-replay). */
export const QUEUED_STEER = "queued_steer";

export interface QueuedSteerMarker {
  type: typeof QUEUED_STEER;
  text: string;
  timestamp?: string;
  /** The steer's command uuid → the live card's id; absent → a replay id. */
  uuid?: string;
  /** Not taken by Claude Code yet. */
  waiting: boolean;
}

/**
 * Rebuilds the overlay Stream history from an SDK transcript
 * (oldest → newest). Used on session open (canvas-replay).
 */
export function transcriptToActivities(messages: SdkMessageLike[]): ActivityPayload[] {
  const ctx: SdkMapperContext = {
    nextActivityId: (() => {
      let n = 0;
      return () => `replay_act_${++n}_${shortId()}`;
    })(),
  };
  const activities: ActivityPayload[] = [];
  const indexById = new Map<string, number>();
  for (const msg of messages) {
    if ((msg as { type?: string }).type === QUEUED_STEER) {
      // A queued user message from Claude Code's queue records (canvas-replay).
      const q = msg as unknown as QueuedSteerMarker;
      const ts = q.timestamp ?? new Date().toISOString();
      activities.push(
        q.uuid ? steerActivity(q.uuid, q.text, ts, q.waiting) : { ...steerActivity("", q.text, ts, q.waiting), activityId: ctx.nextActivityId() }
      );
      continue;
    }
    const userText = transcriptUserText(msg);
    if (userText) {
      activities.push(userMessageActivity(ctx.nextActivityId(), userText, msg.timestamp ?? new Date().toISOString()));
      continue;
    }
    for (const emission of mapSdkMessage(msg, ctx)) {
      if (emission.kind === "activity") {
        // Historical entries are settled; not running.
        const payload =
          emission.payload.status === "running"
            ? { ...emission.payload, status: "completed" as const }
            : emission.payload;
        // Same merge as the live path: a tool_result updates its tool card.
        const at = indexById.get(payload.activityId);
        if (at !== undefined) {
          activities[at] = { ...activities[at], ...payload };
        } else {
          indexById.set(payload.activityId, activities.length);
          activities.push(payload);
        }
      }
    }
  }
  return activities;
}
