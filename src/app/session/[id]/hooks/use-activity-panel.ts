"use client";

import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import { panelStorageKey } from "../state/activity-view";
import {
  AUTO_OPEN_STORAGE_KEY,
  initialPanelState,
  panelReducer,
  readAutoOpen,
} from "../state/activity-panel-auto";

/**
 * Activity panel open/closed state (D2): closed by default, persisted in
 * localStorage per session. User clicks go through openPanel/togglePanel.
 * Auto open (global switch, on by default): mainSent() opens it, mainIdle()
 * closes it again if it was auto-opened and untouched (see activity-panel-auto).
 */
export interface ActivityPanelState {
  open: boolean;
  openPanel: () => void;
  togglePanel: () => void;
  /** Auto open/close switch (global, all sessions). */
  autoOpen: boolean;
  setAutoOpen: (on: boolean) => void;
  /** A send to the main agent was accepted. */
  mainSent: () => void;
  /** The main agent's turn ended (working → idle). */
  mainIdle: () => void;
}

export function useActivityPanel(sessionId: string): ActivityPanelState {
  const [state, dispatch] = useReducer(panelReducer, initialPanelState);
  const [autoOpen, setAutoOpenState] = useState(true);
  const autoOpenRef = useRef(autoOpen);
  autoOpenRef.current = autoOpen;

  // Restore after mount (localStorage is client-only).
  useEffect(() => {
    try {
      dispatch({ type: "restore", open: window.localStorage.getItem(panelStorageKey(sessionId)) === "1" });
      setAutoOpenState(readAutoOpen(window.localStorage.getItem(AUTO_OPEN_STORAGE_KEY)));
    } catch {
      dispatch({ type: "restore", open: false });
    }
  }, [sessionId]);

  // Persist open/closed per session (skips the first render: restore wins).
  const restored = useRef(false);
  useEffect(() => {
    if (!restored.current) {
      restored.current = true;
      return;
    }
    try {
      window.localStorage.setItem(panelStorageKey(sessionId), state.open ? "1" : "0");
    } catch {
      // storage unavailable (private mode) — state still applies for this tab
    }
  }, [sessionId, state.open]);

  const openPanel = useCallback(() => dispatch({ type: "user_open" }), []);
  const togglePanel = useCallback(() => dispatch({ type: "toggle" }), []);
  const mainSent = useCallback(() => dispatch({ type: "main_sent", autoOpen: autoOpenRef.current }), []);
  const mainIdle = useCallback(() => dispatch({ type: "main_idle" }), []);
  const setAutoOpen = useCallback((on: boolean) => {
    setAutoOpenState(on);
    dispatch({ type: "manual" });
    try {
      window.localStorage.setItem(AUTO_OPEN_STORAGE_KEY, on ? "1" : "0");
    } catch {
      // storage unavailable — applies to this tab only
    }
  }, []);

  return { open: state.open, openPanel, togglePanel, autoOpen, setAutoOpen, mainSent, mainIdle };
}
