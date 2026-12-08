"use client";

import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import type { ActivityPanelPatch, ActivityPanelPrefs } from "@/agent/app-prefs";
import {
  initialPanelState,
  panelReducer,
  persistedOpen,
  type PanelAction,
} from "../state/activity-panel-auto";
import { ACTIVITY_PANEL_WIDTH } from "@/lib/panel-width";
import { isActivityToggleKey } from "@/lib/session-sidebar";

/**
 * Activity panel open/closed state: open by default. Stored in the app's
 * prefs file via /api/prefs: each session's last manual open/close, and the
 * last manual choice in any session (what a session with no state of its own
 * starts with). User clicks go through openPanel/togglePanel and are stored;
 * auto open/close never is. Auto open (global switch, off by default):
 * mainSent() opens it, mainIdle() closes it again if it was auto-opened and
 * untouched (see activity-panel-auto).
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
  /** Panel width (px), global like the Sessions panel's. */
  width: number;
  setWidth: (width: number) => void;
  /** Loading or saving the prefs failed (the panel still works in this page). */
  prefsError: string | null;
  clearPrefsError: () => void;
}

async function readJson(res: Response): Promise<Record<string, any>> {
  return (await res.json().catch(() => ({}))) as Record<string, any>;
}

export function useActivityPanel(sessionId: string): ActivityPanelState {
  const [state, dispatch] = useReducer(panelReducer, initialPanelState);
  const stateRef = useRef(state);
  stateRef.current = state;
  const [autoOpen, setAutoOpenState] = useState(false);
  const autoOpenRef = useRef(autoOpen);
  autoOpenRef.current = autoOpen;
  const [width, setWidthState] = useState(ACTIVITY_PANEL_WIDTH.default);
  const [prefsError, setPrefsError] = useState<string | null>(null);
  /** What the user changed in this page — a late prefs fetch never undoes it. */
  const touched = useRef({ open: false, autoOpen: false, width: false });

  const save = useCallback(
    async (patch: ActivityPanelPatch) => {
      try {
        const res = await fetch("/api/prefs", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ activityPanel: patch }),
        });
        const data = await readJson(res);
        if (!res.ok) throw new Error(data.error || `Saving Activity panel prefs failed (HTTP ${res.status})`);
      } catch (err) {
        setPrefsError(err instanceof Error ? err.message : String(err));
      }
    },
    []
  );

  useEffect(() => {
    touched.current = { open: false, autoOpen: false, width: touched.current.width };
    let cancelled = false;
    void fetch(`/api/prefs?session=${encodeURIComponent(sessionId)}`)
      .then(async (res) => {
        const data = await readJson(res);
        if (!res.ok) throw new Error(data.error || `Prefs failed (HTTP ${res.status})`);
        const prefs = data.activityPanel as ActivityPanelPrefs | undefined;
        if (cancelled || !prefs) return;
        if (!touched.current.open) dispatch({ type: "restore", open: prefs.open });
        if (!touched.current.autoOpen) setAutoOpenState(prefs.autoOpen);
        if (!touched.current.width && typeof prefs.width === "number") setWidthState(prefs.width);
      })
      .catch((err) => {
        if (!cancelled) setPrefsError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId]);

  /** Runs a user action; stores the result when it is a manual open/close. */
  const userAction = useCallback(
    (action: PanelAction) => {
      const next = panelReducer(stateRef.current, action);
      stateRef.current = next;
      dispatch(action);
      const open = persistedOpen(action, next);
      if (open === undefined) return;
      touched.current.open = true;
      void save({ sessionId, open });
    },
    [save, sessionId]
  );

  const openPanel = useCallback(() => userAction({ type: "user_open" }), [userAction]);
  const togglePanel = useCallback(() => userAction({ type: "toggle" }), [userAction]);
  const mainSent = useCallback(() => dispatch({ type: "main_sent", autoOpen: autoOpenRef.current }), []);
  const mainIdle = useCallback(() => dispatch({ type: "main_idle" }), []);
  const setAutoOpen = useCallback(
    (on: boolean) => {
      touched.current.autoOpen = true;
      setAutoOpenState(on);
      dispatch({ type: "manual" });
      void save({ autoOpen: on });
    },
    [save]
  );

  const setWidth = useCallback(
    (w: number) => {
      touched.current.width = true;
      setWidthState(w);
      void save({ width: w });
    },
    [save]
  );

  // Ctrl+Alt+B toggles the panel (Ctrl+B is the Sessions panel's).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!isActivityToggleKey(e)) return;
      e.preventDefault();
      togglePanel();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [togglePanel]);

  const clearPrefsError = useCallback(() => setPrefsError(null), []);

  return {
    open: state.open,
    openPanel,
    togglePanel,
    autoOpen,
    setAutoOpen,
    mainSent,
    mainIdle,
    width,
    setWidth,
    prefsError,
    clearPrefsError,
  };
}
