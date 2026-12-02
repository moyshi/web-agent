/**
 * Activity panel open/closed + "auto open" (pure, tested).
 *
 * Auto open (global setting, on by default): a send to the MAIN agent opens
 * the panel; the main agent's turn ending closes it again — but only when
 * the panel was opened that way. Any manual open/close in between (header
 * toggle, collapse button, floating pill, the switch itself) makes the
 * panel the user's again: it then stays as they left it.
 */
export interface PanelState {
  open: boolean;
  /** Opened by auto open and untouched since → the turn's end may close it. */
  autoOpened: boolean;
}

export type PanelAction =
  | { type: "restore"; open: boolean }
  | { type: "toggle" }
  | { type: "user_open" }
  /** A send to the main agent was accepted. */
  | { type: "main_sent"; autoOpen: boolean }
  /** The main agent went working → idle. */
  | { type: "main_idle" }
  /** The user flipped the auto-open switch. */
  | { type: "manual" };

export const initialPanelState: PanelState = { open: false, autoOpened: false };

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

/** Global (all sessions) localStorage key of the auto-open switch; absent = on. */
export const AUTO_OPEN_STORAGE_KEY = "activityPanel.autoOpen";

export function readAutoOpen(stored: string | null): boolean {
  return stored !== "0";
}
