"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ASK_STEP, shouldAutoOpen } from "@/lib/first-run-tour";

/**
 * First-run tour state: reads `tourSeen` from /api/prefs once; opens the tour
 * by itself when the login check passed and it was never finished or
 * skipped. Closing it (Done, Skip, Esc, Ask) stores `tourSeen: true`.
 * replay() / ask() open it again from the header's Help menu.
 */
export interface FirstRunTourState {
  open: boolean;
  /** Step the overlay opens at (0, or the Ask step). */
  startStep: number;
  /** Bumped on every open so the overlay restarts at startStep. */
  openKey: number;
  /** The login check passed (AuthGate). */
  authAllowed: () => void;
  replay: () => void;
  ask: () => void;
  close: () => void;
  /** Loading or saving tourSeen failed (the tour still closes). */
  error: string | null;
  clearError: () => void;
}

export function useFirstRunTour(): FirstRunTourState {
  const [tourSeen, setTourSeen] = useState<boolean | null>(null);
  const [allowed, setAllowed] = useState(false);
  const [open, setOpen] = useState(false);
  const [startStep, setStartStep] = useState(0);
  const [openKey, setOpenKey] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const autoOpened = useRef(false);

  useEffect(() => {
    let cancelled = false;
    void fetch("/api/prefs")
      .then(async (res) => {
        const data = (await res.json().catch(() => ({}))) as { tourSeen?: boolean; error?: string };
        if (!res.ok) throw new Error(data.error || `Prefs failed (HTTP ${res.status})`);
        if (!cancelled) setTourSeen(data.tourSeen === true);
      })
      .catch((err) => {
        // Unknown → never auto-open (no tour on every load when prefs fail).
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const show = useCallback((step: number) => {
    setStartStep(step);
    setOpenKey((k) => k + 1);
    setOpen(true);
  }, []);

  useEffect(() => {
    if (autoOpened.current || !shouldAutoOpen({ authAllowed: allowed, tourSeen })) return;
    autoOpened.current = true;
    show(0);
  }, [allowed, tourSeen, show]);

  const close = useCallback(() => {
    setOpen(false);
    if (tourSeen === true) return;
    setTourSeen(true);
    void fetch("/api/prefs", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tourSeen: true }),
    })
      .then(async (res) => {
        if (res.ok) return;
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(data.error || `Saving tourSeen failed (HTTP ${res.status})`);
      })
      .catch((err) => setError(err instanceof Error ? err.message : String(err)));
  }, [tourSeen]);

  return {
    open,
    startStep,
    openKey,
    authAllowed: useCallback(() => setAllowed(true), []),
    replay: useCallback(() => show(0), [show]),
    ask: useCallback(() => show(ASK_STEP), [show]),
    close,
    error,
    clearError: useCallback(() => setError(null), []),
  };
}
