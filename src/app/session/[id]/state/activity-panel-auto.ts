/**
 * Activity panel open/closed + "auto open" (pure, tested).
 *
 * The panel is open by default. Auto open (global setting, off by default):
 * a send to the MAIN agent opens the panel; the main agent's turn ending
 * closes it again — but only when the panel was opened that way. Any manual
 * open/close in between (header toggle, collapse button, floating pill, the
 * switch itself) makes the panel the user's again: it then stays as they
 * left it.
 *
 * Only manual open/close is stored (see persistedOpen): auto open/close
 * never writes the session's state nor the last choice.
 */
export interface PanelState {
  open: boolean;
  /** Opened by auto open and untouched since → the turn's end may close it. */
  autoOpened: boolean;
}

export type PanelAction =
  /** The stored state arrived (GET /api/prefs). */
  | { type: "restore"; open: boolean }
  | { type: "toggle" }
  | { type: "user_open" }
  /** A send to the main agent was accepted. */
  | { type: "main_sent"; autoOpen: boolean }
  /** The main agent went working → idle. */
  | { type: "main_idle" }
  /** The user flipped the auto-open switch. */
  | { type: "manual" };

/** Before prefs load: the default (open), so a stored "open" never flashes. */
export const initialPanelState: PanelState = { open: true, autoOpened: false };

export function panelReducer(state: PanelState, action: PanelAction): PanelState {
  switch (action.type) {
    case "restore":
      return { open: action.open, autoOpened: false };
    case "toggle":
      return { open: !state.open, autoOpened: false };
    case "user_open":
      return { open: true, autoOpened: false };
    case "main_sent":
      return action.autoOpen && !state.open ? { open: true, autoOpened: true } : state;
    case "main_idle":
      return state.autoOpened ? { open: false, autoOpened: false } : state;
    case "manual":
      return state.autoOpened ? { ...state, autoOpened: false } : state;
  }
}

/**
 * The open/closed value to store after `action` (its result is `next`), or
 * undefined when nothing is stored: only a manual open/close (toggle,
 * user_open) is stored — as the session's state and the last choice.
 */
export function persistedOpen(action: PanelAction, next: PanelState): boolean | undefined {
  return action.type === "toggle" || action.type === "user_open" ? next.open : undefined;
}
