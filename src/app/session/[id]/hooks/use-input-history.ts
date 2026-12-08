"use client";

/**
 * The session's text-box history in an app text box (the Activity
 * composers): ↑/↓ recall, terminal-like (logic: src/shared/input-history.ts),
 * and `record` for a sent text. The list is the session's ONE list
 * (GET/POST /api/sessions/<id>/history), shared with the canvas reply
 * fields and the welcome box: read on mount and again when the box gains
 * focus, so another box's sends show up without a reload.
 */

import type React from "react";
import { useCallback, useEffect, useRef } from "react";
import { inputHistory, type HistoryNavState } from "@/shared/input-history";

const REFETCH_MS = 500;

export function useInputHistory(sessionId: string) {
  const entries = useRef<string[]>([]);
  const nav = useRef<HistoryNavState>(inputHistory.initialState());
  const fetchedAt = useRef(0);
  const url = `/api/sessions/${encodeURIComponent(sessionId)}/history`;

  const take = useCallback((j: unknown) => {
    if (j && typeof j === "object" && Array.isArray((j as { entries?: unknown }).entries)) {
      entries.current = inputHistory.normalizeList(j);
    }
  }, []);

  /** Re-reads the list (at most every REFETCH_MS unless forced). */
  const refresh = useCallback(
    (force = false) => {
      const now = Date.now();
      if (!force && now - fetchedAt.current < REFETCH_MS) return;
      fetchedAt.current = now;
      fetch(url, { cache: "no-store" })
        .then((r) => (r.ok ? r.json() : null))
        .then(take)
        .catch(() => {});
    },
    [url, take]
  );

  useEffect(() => {
    refresh(true);
  }, [refresh]);

  /** A sent text → the list (here at once, then saved). */
  const record = useCallback(
    (text: string) => {
      const next = inputHistory.addEntry(entries.current, text);
      if (next === entries.current) return;
      entries.current = next;
      nav.current = inputHistory.initialState();
      fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ texts: [text] }) })
        .then((r) => (r.ok ? r.json() : null))
        .then(take)
        .catch(() => {});
    },
    [url, take]
  );

  /**
   * ↑/↓ in a <textarea>: true when the key recalled an entry (default
   * prevented, `setText` called, caret put at the end).
   */
  const onKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLTextAreaElement | HTMLInputElement>, setText: (value: string) => void): boolean => {
      if (e.defaultPrevented || !inputHistory.isNavigationKey(e.nativeEvent)) return false;
      const el = e.currentTarget;
      if (el.readOnly || el.disabled) return false;
      const r = inputHistory.navigate(nav.current, entries.current, e.key === "ArrowUp" ? "up" : "down", {
        value: el.value,
        selectionStart: el.selectionStart,
        selectionEnd: el.selectionEnd,
        multiline: el.tagName === "TEXTAREA",
      });
      nav.current = r.state;
      if (!r.handled) return false;
      e.preventDefault();
      setText(r.value);
      const end = r.value.length;
      requestAnimationFrame(() => {
        try {
          el.setSelectionRange(end, end);
        } catch {
          // detached
        }
      });
      return true;
    },
    []
  );

  return { refresh, record, onKeyDown };
}
