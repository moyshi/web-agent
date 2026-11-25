/**
 * Renderer: Pure Tree Reducer
 *
 * The main canvas tree as exactly one of:
 *   empty                — nothing received yet
 *   ok(tree)             — the last snapshot was valid and is shown
 *   error(tree?, error)  — the last snapshot failed validation; the last
 *                          good tree (if any) stays on screen
 *
 * - idempotent by eventId (a bounded window of recent ids — replays after
 *   a reconnect are recent; the revision guard covers anything older)
 * - a "save" snapshot with a LOWER revision than the one shown is stale
 *   and dropped; the same revision re-sent (an invalid save re-sends the
 *   last good tree) applies. A "bootstrap" / "resync" is a full resync
 *   and always replaces (revisions restart when the server restarts).
 */

import { validateComponentTree } from "@/protocol";
import type { ComponentTree, TreeSnapshotPayload } from "@/protocol";

/** How many recent event ids are remembered for dedupe. */
export const SEEN_EVENT_LIMIT = 200;

type Seen = { readonly seen: readonly string[] };

export type TreeState =
  | ({ kind: "empty" } & Seen)
  | ({ kind: "ok"; tree: ComponentTree } & Seen)
  | ({ kind: "error"; tree: ComponentTree | null; error: string } & Seen);

export type TreeAction =
  | { type: "APPLY_SNAPSHOT"; eventId: string; payload: TreeSnapshotPayload }
  /** canvas.state (main canvas): the saved state changed — same revision, no reload. */
  | { type: "APPLY_STATE"; state: Record<string, unknown> };

export const initialTreeState: TreeState = { kind: "empty", seen: [] };

/** The tree on screen: the newest valid one (also while in error). */
export function shownTree(state: TreeState): ComponentTree | null {
  return state.kind === "empty" ? null : state.tree;
}

function remember(seen: readonly string[], eventId: string): readonly string[] {
  const next = [...seen, eventId];
  return next.length > SEEN_EVENT_LIMIT ? next.slice(next.length - SEEN_EVENT_LIMIT) : next;
}

/**
 * The shown tree with a new root.state (revision unchanged, so the iframe
 * is NOT remounted; a later remount starts from the newest state).
 */
function withState(state: TreeState, canvasState: Record<string, unknown>): TreeState {
  if (state.kind === "empty" || !state.tree) return state;
  const root = { ...state.tree.root };
  if (Object.keys(canvasState).length > 0) root.state = canvasState;
  else delete root.state;
  return { ...state, tree: { ...state.tree, root } };
}

export function treeReducer(state: TreeState, action: TreeAction): TreeState {
  if (action.type === "APPLY_STATE") return withState(state, action.state);
  if (state.seen.includes(action.eventId)) return state;
  const { payload } = action;
  const current = shownTree(state);
  if (payload.reason === "save" && current && payload.tree?.revision < current.revision) return state;

  const seen = remember(state.seen, action.eventId);
  try {
    return { kind: "ok", tree: validateComponentTree(payload.tree), seen };
  } catch (err) {
    return {
      kind: "error",
      tree: current,
      error: err instanceof Error ? err.message : "Invalid snapshot received",
      seen,
    };
  }
}
