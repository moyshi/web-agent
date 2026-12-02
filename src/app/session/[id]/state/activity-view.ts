/**
 * Activity panel view model (D3/D4) — pure functions over the session
 * reducer's activity list + box state. No React.
 *
 *  - agent: an activity with `box` belongs to that box agent; without it,
 *    to the main agent. Box activity never shows in the Main tab (D4).
 *  - tabs: Main | one per box (first seen order) | All. `working` drives
 *    the dot: main = session status running; box = box.state not ended.
 *  - category: thoughts = thinking + assistant text; tools = kind "tool".
 *  - chat: buildChat turns a tab's activities into chat items (below).
 */

import type { ActivityPayload, BoxStatePayload } from "@/protocol";

export const MAIN_TAB = "main";
export const ALL_TAB = "all";

export interface ActivityTab {
  /** "main", "all" or `box:<name>`. */
  id: string;
  label: string;
  working: boolean;
}

export function boxTabId(box: string): string {
  return `box:${box}`;
}

/** Which agent produced the activity: "main" or the box name. */
export function activityAgent(a: ActivityPayload): string {
  return a.box ? a.box : MAIN_TAB;
}

export function activityCategory(a: ActivityPayload): "thought" | "tool" | "other" {
  if (a.kind === "tool") return "tool";
  const raw = a.rawEvent as { type?: unknown } | undefined;
  const t = typeof raw?.type === "string" ? raw.type : "";
  if (t === "thinking" || t === "thinking_delta" || t === "text" || t === "text_delta") return "thought";
  return "other";
}

export function buildTabs(
  activities: ActivityPayload[],
  boxes: BoxStatePayload[],
  mainWorking: boolean
): ActivityTab[] {
  const names: string[] = [];
  const seen = new Set<string>();
  const add = (name: string) => {
    if (!seen.has(name)) {
      seen.add(name);
      names.push(name);
    }
  };
  for (const b of boxes) add(b.box);
  for (const a of activities) if (a.box) add(a.box);

  const live = new Set(boxes.filter((b) => !b.ended).map((b) => b.box));
  return [
    { id: MAIN_TAB, label: "Main", working: mainWorking },
    ...names.map((name) => ({ id: boxTabId(name), label: name, working: live.has(name) })),
    { id: ALL_TAB, label: "All", working: mainWorking || live.size > 0 },
  ];
}

export function selectActivities(activities: ActivityPayload[], tabId: string): ActivityPayload[] {
  return activities.filter((a) => {
    if (tabId === MAIN_TAB && a.box) return false;
    if (tabId.startsWith("box:") && a.box !== tabId.slice(4)) return false;
    return true;
  });
}

// ------------------------------------------------------------- chat view
//
// The panel reads like a Claude chat: the user's messages are right
// bubbles, the agent's text is plain prose, its reasoning is a "Thinking"
// and every run of thinking + tool calls between two messages folds into
// one "steps" row.

/** A slide click, parsed from a "[Slide Action: name] (canvas WxH) payload" message. */
export interface SlideClick {
  action: string;
  /** The form values / extras as label → value pairs (empty when none). */
  fields: { key: string; value: string }[];
  /** Free text that was not JSON (a custom prompt). */
  text?: string;
}

export type ChatItem =
  | {
      type: "user";
      id: string;
      agent: string;
      timestamp: string;
      text: string;
      slide?: SlideClick;
      /** Claude Code holds it until the running command finishes (muted label under the bubble). */
      waiting?: boolean;
      /** The agent's run ended before it took the message. */
      undelivered?: boolean;
    }
  | { type: "text"; id: string; agent: string; timestamp: string; text: string; streaming: boolean }
  | { type: "steps"; id: string; agent: string; timestamp: string; steps: ActivityPayload[]; running: boolean }
  | {
      type: "notice";
      id: string;
      agent: string;
      timestamp: string;
      text: string;
      detail?: string;
      tone: "muted" | "error";
    };

function rawType(a: ActivityPayload): string {
  const raw = a.rawEvent as { type?: unknown } | undefined;
  return typeof raw?.type === "string" ? raw.type : "";
}

function rawText(a: ActivityPayload): string | undefined {
  const raw = a.rawEvent as { text?: unknown } | undefined;
  return typeof raw?.text === "string" ? raw.text : undefined;
}

const SLIDE_RE = /^\[Slide Action: ([^\]]+)\](?: \(canvas [^)]*\))?\s*([\s\S]*)$/;
const BOX_REPORT_RE = /^\[Box agent "([^"]+)" (\w+)[^\]]*\]\s*([\s\S]*)$/;

/** "[Slide Action: …]" → the click; anything else → null. */
export function parseSlideAction(text: string): SlideClick | null {
  const m = SLIDE_RE.exec(text.trim());
  if (!m) return null;
  const action = m[1].trim();
  const rest = m[2].trim();
  if (!rest) return { action, fields: [] };
  try {
    const parsed: unknown = JSON.parse(rest);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const fields = Object.entries(parsed as Record<string, unknown>)
        .filter(([, v]) => v !== "" && v !== null && v !== undefined)
        .map(([key, v]) => ({ key, value: typeof v === "string" ? v : JSON.stringify(v) }));
      return { action, fields };
    }
  } catch {
    // not JSON: a custom prompt
  }
  return { action, fields: [], text: rest };
}

function userItem(a: ActivityPayload, text: string): ChatItem {
  const agent = activityAgent(a);
  const report = BOX_REPORT_RE.exec(text);
  if (report) {
    return {
      type: "notice",
      id: a.activityId,
      agent,
      timestamp: a.timestamp,
      text: `Sub-agent "${report[1]}" ${report[2]}`,
      detail: report[3].trim() || undefined,
      tone: report[2] === "failed" ? "error" : "muted",
    };
  }
  const slide = parseSlideAction(text);
  return {
    type: "user",
    id: a.activityId,
    agent,
    timestamp: a.timestamp,
    text,
    slide: slide ?? undefined,
    ...(a.waiting ? { waiting: true } : {}),
    ...(a.status === "cancelled" ? { undelivered: true } : {}),
  };
}

/** The muted label under a user message the agent has not received yet. */
export const WAITING_LABEL = "waiting: delivered when the current command finishes";
export const UNDELIVERED_LABEL = "not delivered: the agent's run ended first";

/** "local_bash" → "Shell", … — the Background strip's type label. */
export function backgroundTaskKind(taskType: string): "agent" | "shell" | "monitor" | "workflow" | "task" {
  if (taskType === "local_agent" || taskType === "remote_agent") return "agent";
  if (taskType === "local_bash") return "shell";
  if (taskType === "monitor" || taskType === "local_monitor") return "monitor";
  if (taskType.includes("workflow")) return "workflow";
  return "task";
}

/** Groups the tab's activities into chat items (oldest → newest). */
export function buildChat(activities: ActivityPayload[]): ChatItem[] {
  const items: ChatItem[] = [];
  for (const a of activities) {
    const t = rawType(a);
    const agent = activityAgent(a);
    if (t === "user_message" || t === "user_steer" || t === "box_input") {
      items.push(userItem(a, rawText(a) ?? a.description ?? ""));
      continue;
    }
    if (t === "text" || t === "text_delta") {
      const text = rawText(a) ?? a.description ?? "";
      if (text.trim()) {
        items.push({
          type: "text",
          id: a.activityId,
          agent,
          timestamp: a.timestamp,
          text,
          streaming: a.status === "running",
        });
      }
      continue;
    }
    const thinking = t === "thinking" || t === "thinking_delta";
    // Empty thinking = the model's reasoning was not shown (display
    // "omitted"): nothing to render.
    if (thinking && !thoughtText(a).trim()) continue;
    if (thinking || a.kind === "tool") {
      // Thoughts and tool calls between two messages fold into ONE row.
      const last = items[items.length - 1];
      if (last && last.type === "steps" && last.agent === agent) {
        last.steps.push(a);
        last.running = last.steps.some((s) => s.status === "running");
      } else {
        items.push({
          type: "steps",
          id: `steps_${a.activityId}`,
          agent,
          timestamp: a.timestamp,
          steps: [a],
          running: a.status === "running",
        });
      }
      continue;
    }
    // A finished turn needs no line of its own in a chat.
    if (t === "result_success") continue;
    const failed = a.kind === "error" || a.status === "failed";
    items.push({
      type: "notice",
      id: a.activityId,
      agent,
      timestamp: a.timestamp,
      text: a.title,
      detail: a.description && a.description !== a.title ? a.description : undefined,
      tone: failed ? "error" : "muted",
    });
  }
  return items;
}

/** A thinking step's text (the full text, also while it streams). */
export function thoughtText(a: ActivityPayload): string {
  return rawText(a) ?? a.description ?? "";
}

/** True for a thinking step (vs a tool call) inside a steps row. */
export function isThought(a: ActivityPayload): boolean {
  const t = rawType(a);
  return t === "thinking" || t === "thinking_delta";
}

/** "Thought 2× · used 3 tools · Read, Grep" — the steps row label. */
export function stepsSummary(steps: ActivityPayload[]): string {
  const tools = steps.filter((s) => !isThought(s));
  const thoughts = steps.length - tools.length;
  const thoughtPart = thoughts === 0 ? "" : thoughts === 1 ? "Thought" : `Thought ${thoughts}×`;
  if (tools.length === 0) return thoughtPart;
  const names: string[] = [];
  for (const s of tools) {
    const raw = s.rawEvent as { tool?: unknown } | undefined;
    const name = shortToolName(typeof raw?.tool === "string" ? raw.tool : s.title.replace(/^Tool: /, ""));
    if (!names.includes(name)) names.push(name);
  }
  const shown = names.slice(0, 3).join(", ") + (names.length > 3 ? ` +${names.length - 3}` : "");
  const head = tools.length === 1 ? `Used ${shown}` : `Used ${tools.length} tools · ${shown}`;
  return thoughtPart ? `${thoughtPart} · ${head[0].toLowerCase()}${head.slice(1)}` : head;
}

/** "mcp__canvas__run_js" → "run_js"; "Read" stays. */
export function shortToolName(name: string): string {
  const parts = name.split("__");
  return parts.length >= 3 ? parts.slice(2).join("__") : name;
}

/** Full text for the card's details (falls back to the description). */
export function activityDetail(a: ActivityPayload): string {
  const raw = a.rawEvent as Record<string, unknown> | undefined;
  if (raw && typeof raw === "object") {
    if (typeof raw.text === "string") return raw.text;
    const parts: string[] = [];
    if (raw.input !== undefined) parts.push(`Input:\n${stringify(raw.input)}`);
    if (raw.output !== undefined) parts.push(`Output:\n${stringify(raw.output)}`);
    if (parts.length > 0) return parts.join("\n\n");
  }
  return a.description ?? "";
}

function stringify(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    // tool_result content blocks: [{type:"text", text}] → join the texts
    const texts = value
      .map((v) => (v && typeof v === "object" && typeof (v as { text?: unknown }).text === "string" ? (v as { text: string }).text : null))
      .filter((t): t is string => t !== null);
    if (texts.length === value.length && texts.length > 0) return texts.join("\n");
  }
  try {
    return JSON.stringify(value, null, 2) ?? "";
  } catch {
    return String(value);
  }
}

/** localStorage key of the panel's open/closed state for a session. */
export function panelStorageKey(sessionId: string): string {
  return `activityPanel.open.${sessionId}`;
}
