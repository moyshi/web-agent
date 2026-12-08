"use client";

import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, Check, Loader2, PanelLeftOpen, PanelRightOpen, Send, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import {
  TOUR_LABELS,
  TOUR_STEPS,
  clampStep,
  isLastStep,
  placeCard,
  spotlightRect,
  type Rect,
} from "@/lib/first-run-tour";

/**
 * First-run tour overlay (host-drawn, over the whole session page). Each step
 * highlights its real control when it is on screen, else shows a centered
 * card. Skip is always visible; Esc closes; Back / Next and step dots. The
 * last step asks the agent: the text goes to the main agent as a normal
 * message (same path as the Activity panel's message box).
 */
export interface FirstRunTourProps {
  open: boolean;
  startStep: number;
  /** Changes on every open: restarts at startStep. */
  openKey: number;
  /** Done, Skip, Esc or a sent question. */
  onClose: () => void;
  /** Sends the question; resolves to an error message or null. */
  onAsk: (text: string) => Promise<string | null>;
  error: string | null;
  onDismissError: () => void;
}

function findAnchor(selectors: string[]): Rect | null {
  for (const sel of selectors) {
    const el = document.querySelector(sel);
    if (!el) continue;
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) return { top: r.top, left: r.left, width: r.width, height: r.height };
  }
  return null;
}

export function FirstRunTour({ open, startStep, openKey, onClose, onAsk, error, onDismissError }: FirstRunTourProps) {
  const [step, setStep] = useState(startStep);
  const [spot, setSpot] = useState<Rect | null>(null);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const [question, setQuestion] = useState("");
  const [sending, setSending] = useState(false);
  const [askError, setAskError] = useState<string | null>(null);
  /** The step's panel toggle: null = no toggle on this step / not on screen. */
  const [panelOpen, setPanelOpen] = useState<boolean | null>(null);
  const cardRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setStep(clampStep(startStep));
    setQuestion("");
    setAskError(null);
    setSending(false);
  }, [openKey, startStep]);

  const current = TOUR_STEPS[clampStep(step)];
  const last = isLastStep(step);

  // Measure the anchor + place the card; again on resize / layout changes.
  const measure = useCallback(() => {
    const vp = { width: window.innerWidth, height: window.innerHeight };
    const anchor = findAnchor(current.anchors);
    const s = anchor ? spotlightRect(anchor, vp) : null;
    setSpot(s);
    const toggle = current.toggle ? document.querySelector(current.toggle) : null;
    setPanelOpen(toggle ? toggle.getAttribute("aria-pressed") === "true" : null);
    const card = cardRef.current;
    const size = card ? { width: card.offsetWidth, height: card.offsetHeight } : { width: 360, height: 200 };
    setPos(placeCard(s, size, vp));
  }, [current]);

  useLayoutEffect(() => {
    if (!open) return;
    measure();
    const ro = new ResizeObserver(measure);
    if (cardRef.current) ro.observe(cardRef.current);
    ro.observe(document.body);
    window.addEventListener("resize", measure);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [open, measure, step]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open, onClose]);

  // Focus the card on each step (keyboard users land in the tour).
  useEffect(() => {
    if (open) cardRef.current?.focus();
  }, [open, step]);

  const ask = async (e: React.FormEvent) => {
    e.preventDefault();
    const text = question.trim();
    if (!text || sending) return;
    setSending(true);
    setAskError(null);
    const err = await onAsk(text);
    setSending(false);
    if (err) setAskError(err);
    else onClose();
  };

  return (
    <>
      {error && !open ? (
        <div
          role="alert"
          className="fixed bottom-4 left-4 z-[70] flex max-w-sm items-start gap-2 rounded-lg border border-destructive/30 bg-card px-3 py-2 text-xs text-red-300 shadow-lg"
        >
          <span className="min-w-0 flex-1">Help: {error}</span>
          <button aria-label="Dismiss" onClick={onDismissError} className="text-muted-foreground hover:text-foreground">
            <X className="size-3.5" />
          </button>
        </div>
      ) : null}
      {open ? (
        <div data-testid="first-run-tour" className="fixed inset-0 z-[60]" role="dialog" aria-modal="true" aria-labelledby="tour-title">
          {/* Dim everything; the spotlight cuts a hole with its own shadow. */}
          {spot ? (
            <div
              aria-hidden
              className="pointer-events-none absolute rounded-lg ring-2 ring-primary transition-all duration-200 ease-out"
              style={{ ...spot, boxShadow: "0 0 0 9999px rgb(0 0 0 / 0.6)" }}
            />
          ) : (
            <div aria-hidden className="absolute inset-0 bg-black/60" />
          )}
          {/* Clicks outside the card do nothing (Skip / Esc close). */}
          <div className="absolute inset-0" />
          <div
            ref={cardRef}
            tabIndex={-1}
            className={cn(
              "absolute w-[360px] max-w-[calc(100vw-24px)] rounded-xl border bg-card p-5 text-card-foreground shadow-2xl outline-none",
              "animate-in fade-in-0 zoom-in-95 duration-200",
              !pos && "invisible"
            )}
            style={pos ? { top: pos.top, left: pos.left } : undefined}
          >
            <div className="flex items-start justify-between gap-3">
              <p className="text-xs text-muted-foreground">
                Step {clampStep(step) + 1} of {TOUR_STEPS.length}
              </p>
              <Button variant="ghost" size="sm" className="-mr-2 -mt-1.5 h-7 px-2 text-muted-foreground" onClick={onClose}>
                Skip
              </Button>
            </div>
            <h2 id="tour-title" className="mt-1 text-base font-semibold tracking-tight">
              {current.title}
            </h2>
            <p className="mt-1.5 text-sm text-muted-foreground">{current.body}</p>

            {panelOpen !== null ? (
              <Button
                variant="secondary"
                size="sm"
                className="mt-3"
                disabled={panelOpen}
                onClick={() => {
                  const el = current.toggle ? document.querySelector<HTMLElement>(current.toggle) : null;
                  if (el && el.getAttribute("aria-pressed") !== "true") el.click();
                  // The panel animates open; re-measure once it settled.
                  requestAnimationFrame(() => setTimeout(measure, 250));
                }}
              >
                {panelOpen ? (
                  <>
                    <Check /> Open
                  </>
                ) : (
                  <>
                    {current.id === "sessions" ? <PanelLeftOpen /> : <PanelRightOpen />} Open it
                  </>
                )}
              </Button>
            ) : null}

            {current.id === "ask" ? (
              <form onSubmit={(e) => void ask(e)} className="mt-4 flex gap-2">
                <Input
                  autoFocus
                  aria-label={TOUR_LABELS.ask}
                  placeholder={TOUR_LABELS.ask}
                  value={question}
                  onChange={(e) => setQuestion(e.target.value)}
                  disabled={sending}
                />
                <Button type="submit" variant="secondary" disabled={!question.trim() || sending}>
                  {sending ? <Loader2 className="animate-spin" /> : <Send />} Ask
                </Button>
              </form>
            ) : null}
            {askError ? (
              <p role="alert" className="mt-2 text-xs text-red-400">
                {askError}
              </p>
            ) : null}

            <div className="mt-5 flex items-center justify-between gap-3">
              <div className="flex gap-1.5" aria-label="Steps">
                {TOUR_STEPS.map((s, i) => (
                  <button
                    key={s.id}
                    aria-label={`Step ${i + 1}: ${s.title}`}
                    aria-current={i === clampStep(step) ? "step" : undefined}
                    onClick={() => setStep(i)}
                    className={cn(
                      "size-2 rounded-full transition-colors",
                      i === clampStep(step) ? "bg-primary" : "bg-muted-foreground/40 hover:bg-muted-foreground"
                    )}
                  />
                ))}
              </div>
              <div className="flex gap-2">
                {clampStep(step) > 0 ? (
                  <Button variant="outline" size="sm" onClick={() => setStep((s) => clampStep(s - 1))}>
                    <ArrowLeft /> Back
                  </Button>
                ) : null}
                {last ? (
                  <Button size="sm" onClick={onClose}>
                    Done
                  </Button>
                ) : (
                  <Button size="sm" onClick={() => setStep((s) => clampStep(s + 1))}>
                    Next <ArrowRight />
                  </Button>
                )}
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}
