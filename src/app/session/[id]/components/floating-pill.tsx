"use client";

import React, { useEffect, useState } from "react";
import { Check } from "lucide-react";
import { cn } from "@/lib/utils";
import { StatusDot } from "@/components/chrome";
import { formatElapsed, type FloatingPillState } from "../state/agent-status";

/**
 * Top-center stack over the canvas (D7/D8): the floating status pill, then
 * the approval cards right below it — one flex column, so they never
 * overlap. The wrapper is pointer-events:none; only its children opt in,
 * so the slide stays clickable around them.
 */
export function CanvasTopStack({ children }: { children: React.ReactNode }) {
  return (
    <div className="pointer-events-none absolute left-1/2 top-3 z-[60] flex w-[min(640px,calc(100%-32px))] -translate-x-1/2 flex-col items-center gap-2">
      {children}
    </div>
  );
}

export interface FloatingPillProps {
  pill: FloatingPillState | null;
  /** Date.now() when the main agent started working; null = not working. */
  workingSince: number | null;
  onClick: () => void;
}

/** Ticking m:ss since `since` (re-renders once a second while set). */
function useElapsed(since: number | null): string | null {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (since === null) return;
    setNow(Date.now());
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [since]);
  return since === null ? null : formatElapsed(now - since);
}

export function FloatingPill({ pill, workingSince, onClick }: FloatingPillProps) {
  const elapsed = useElapsed(pill ? workingSince : null);
  if (!pill) return null;

  const approval = pill.tone === "approval";

  return (
    <button
      type="button"
      onClick={onClick}
      title="Open the activity panel"
      className={cn(
        "pointer-events-auto flex h-8 max-w-full items-center gap-2 whitespace-nowrap rounded-full border px-3.5 text-xs shadow-lg shadow-black/40 backdrop-blur-md outline-none transition-colors",
        "animate-in fade-in-0 slide-in-from-top-2 duration-300",
        "focus-visible:ring-[3px] focus-visible:ring-ring/50",
        approval
          ? "border-amber-400/40 bg-amber-950/85 text-amber-100 hover:bg-amber-950"
          : "border-border bg-popover/85 text-foreground hover:bg-popover"
      )}
    >
      <StatusDot tone={approval ? "approval" : "working"} pulse className="size-2" />
      <span className="font-medium">{pill.label}</span>
      {elapsed !== null && (
        <span className={cn("font-mono tabular-nums", approval ? "text-amber-300/80" : "text-muted-foreground")}>
          {elapsed}
        </span>
      )}
      {pill.tone === "working" && (
        <span className="min-w-0 truncate text-muted-foreground">
          <span aria-hidden className="mr-2 text-border">|</span>
          {pill.step}
        </span>
      )}
    </button>
  );
}

/**
 * "✓ Sent" toast (D9): shows for ~2s each time `signal` changes (a slide
 * click or composer send succeeded). Non-blocking: pointer-events none.
 */
export function SentToast({ signal }: { signal: number }) {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (signal === 0) return;
    setVisible(true);
    const t = window.setTimeout(() => setVisible(false), 2000);
    return () => window.clearTimeout(t);
  }, [signal]);
  if (!visible) return null;
  return (
    <div
      role="status"
      className="pointer-events-none absolute bottom-5 left-1/2 z-[70] flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-emerald-400/30 bg-emerald-950/90 px-3.5 py-1.5 text-xs font-medium text-emerald-100 shadow-lg shadow-black/40 backdrop-blur-md animate-in fade-in-0 slide-in-from-bottom-2 duration-200"
    >
      <Check className="size-3.5 text-emerald-400" aria-hidden />
      Sent
    </div>
  );
}
