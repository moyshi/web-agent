/**
 * Shared: per-session text-box history (typed view of the pure module).
 *
 * The logic lives ONCE, in public/canvas/input-history.js: canvas pages load
 * it as a plain script (window.WebAgentInputHistory, before runtime.js); the
 * app and the server import it here. The import only runs the file, which
 * sets globalThis.WebAgentInputHistory (it is a classic script, not a module).
 */
import "../../public/canvas/input-history.js";

/** One text field's ↑/↓ state: index -1 = the user's own text (the draft). */
export interface HistoryNavState {
  index: number;
  draft: string;
  entries: string[];
}

export interface HistoryField {
  value: string;
  selectionStart?: number | null;
  selectionEnd?: number | null;
  /** A <textarea> (↑ needs the caret on the first line); false = single-line input. */
  multiline: boolean;
}

export interface HistoryNavResult {
  handled: boolean;
  state: HistoryNavState;
  value: string;
}

export interface HistoryKeyEvent {
  key: string;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  isComposing?: boolean;
  keyCode?: number;
}

export interface InputHistoryApi {
  MAX_ENTRIES: number;
  MAX_ENTRY_CHARS: number;
  normalizeEntry(text: unknown): string;
  addEntry(list: readonly string[], text: unknown, max?: number): string[];
  addEntries(list: readonly string[], texts: readonly unknown[], max?: number): string[];
  normalizeList(raw: unknown): string[];
  initialState(): HistoryNavState;
  isNavigationKey(e: HistoryKeyEvent): boolean;
  caretOnFirstLine(field: HistoryField): boolean;
  navigate(state: HistoryNavState, entries: readonly string[], direction: "up" | "down", field: HistoryField): HistoryNavResult;
}

const api = (globalThis as unknown as { WebAgentInputHistory?: InputHistoryApi }).WebAgentInputHistory;
if (!api) throw new Error("input-history: public/canvas/input-history.js did not load");

export const inputHistory: InputHistoryApi = api;
export const MAX_HISTORY_ENTRIES = api.MAX_ENTRIES;
