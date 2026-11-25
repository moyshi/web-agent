/**
 * Activity panel view model (D3/D4) — pure functions over the session
 * reducer's activity list + box state. No React.
 *
 *  - agent: an activity with `box` belongs to that box agent; without it,
 *    to the main agent. Box activity never shows in the Main tab (D4).
 *  - tabs: Main | one per box (first seen order) | All. `working` drives
 *    the dot: main = session status running; box = box.state not ended.
 *  - category: thoughts = thinking + assistant text; tools = kind "tool".
 */

import type { ActivityPayload, BoxStatePayload } from "@/protocol";

export const MAIN_TAB = "main";
export const ALL_TAB = "all";

export type ActivityFilter = "all" | "thoughts" | "tools";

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

export function selectActivities(
  activities: ActivityPayload[],
  tabId: string,
  filter: ActivityFilter
): ActivityPayload[] {
  return activities.filter((a) => {
    if (tabId === MAIN_TAB && a.box) return false;
    if (tabId.startsWith("box:") && a.box !== tabId.slice(4)) return false;
    if (filter === "thoughts") return activityCategory(a) === "thought";
    if (filter === "tools") return activityCategory(a) === "tool";
    return true;
  });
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
