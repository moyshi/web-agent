"use client";

import { useCallback, useEffect, useState } from "react";
import { panelStorageKey } from "../state/activity-view";

/**
 * Activity panel open/closed state (D2): closed by default, persisted in
 * localStorage per session. Changes ONLY through the returned setters —
 * which callers wire to user clicks (rail toggle, later the floating pill).
 * Nothing in the event pipeline touches it.
 */
export interface ActivityPanelState {
  open: boolean;
  openPanel: () => void;
  closePanel: () => void;
  togglePanel: () => void;
}

export function useActivityPanel(sessionId: string): ActivityPanelState {
  const [open, setOpenState] = useState(false);

  // Restore after mount (localStorage is client-only).
  useEffect(() => {
    try {
      setOpenState(window.localStorage.getItem(panelStorageKey(sessionId)) === "1");
    } catch {
      setOpenState(false);
    }
  }, [sessionId]);

  const setOpen = useCallback(
    (next: boolean) => {
      setOpenState(next);
      try {
        window.localStorage.setItem(panelStorageKey(sessionId), next ? "1" : "0");
      } catch {
        // storage unavailable (private mode) — state still applies for this tab
      }
    },
    [sessionId]
  );

  const openPanel = useCallback(() => setOpen(true), [setOpen]);
  const closePanel = useCallback(() => setOpen(false), [setOpen]);
  const togglePanel = useCallback(() => setOpen(!open), [setOpen, open]);

  return { open, openPanel, closePanel, togglePanel };
}
