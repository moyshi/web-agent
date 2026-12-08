"use client";

/**
 * The frame both side panels (Sessions on the left, Activity on the right)
 * share, so they look and behave the same apart from their content: border,
 * open animation, title bar with the panel's actions + a Hide button (with
 * its shortcut), the error line, and a drag handle on the inner edge.
 *
 * Resizing: the handle captures the pointer and every iframe on the page
 * ignores the mouse while dragging (html[data-panel-resizing], globals.css),
 * so the drag keeps following the mouse over the canvas and always ends on
 * release. The width is written straight to the element once per frame (no
 * React render of the panel's content while dragging) and handed to
 * `onWidthChange` once, on release. The canvas keeps at least
 * CANVAS_MIN_WIDTH. Double-click resets to the default width; arrow keys
 * move the focused handle.
 */

import * as React from "react";
import { AlertCircle, PanelLeftClose, PanelRightClose, X, type LucideIcon } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Hint, PanelHeader } from "@/components/chrome";
import { cn } from "@/lib/utils";
import { CANVAS_MIN_WIDTH, clampPanelWidth, type PanelWidthLimits } from "@/lib/panel-width";

const KEY_STEP = 16;

export interface SidePanelProps {
  side: "left" | "right";
  icon: LucideIcon;
  title: string;
  /** Saved width (px). */
  width: number;
  limits: PanelWidthLimits;
  /** Called once per finished drag / key press / reset with the new width. */
  onWidthChange: (width: number) => void;
  /** Hide button in the title bar. */
  onHide: () => void;
  hideShortcut?: string;
  /** Extra buttons in the title bar, before Hide. */
  actions?: React.ReactNode;
  error?: string | null;
  onDismissError?: () => void;
  children: React.ReactNode;
}

export function SidePanel({
  side,
  icon,
  title,
  width,
  limits,
  onWidthChange,
  onHide,
  hideShortcut,
  actions,
  error,
  onDismissError,
  children,
}: SidePanelProps) {
  const ref = React.useRef<HTMLElement>(null);
  const [dragging, setDragging] = React.useState(false);
  const HideIcon = side === "left" ? PanelLeftClose : PanelRightClose;
  const hideLabel = `Hide ${title.toLowerCase()}`;

  /** Largest width that still leaves the canvas CANVAS_MIN_WIDTH. */
  const roomFor = (current: number): number => {
    const el = ref.current;
    const parent = el?.parentElement;
    if (!el || !parent) return limits.max;
    let others = 0;
    for (const child of Array.from(parent.children)) {
      if (child !== el && child.tagName === "ASIDE") others += (child as HTMLElement).offsetWidth;
    }
    const canvas = parent.clientWidth - others - current;
    return current + Math.max(0, canvas - CANVAS_MIN_WIDTH);
  };

  const fit = (w: number, room: number) => clampPanelWidth(Math.min(w, room), limits);

  const commit = (w: number) => {
    if (ref.current) ref.current.style.width = `${w}px`;
    if (w !== width) onWidthChange(w);
  };

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const handle = e.currentTarget;
    const pointerId = e.pointerId;
    handle.setPointerCapture(pointerId);
    const startX = e.clientX;
    const startW = ref.current?.offsetWidth ?? width;
    const room = roomFor(startW);
    const dir = side === "left" ? 1 : -1;
    let latest = startW;
    let frame = 0;
    const root = document.documentElement;
    root.dataset.panelResizing = "";
    setDragging(true);

    const onMove = (ev: PointerEvent) => {
      latest = fit(startW + dir * (ev.clientX - startX), room);
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        if (ref.current) ref.current.style.width = `${latest}px`;
      });
    };
    const onEnd = () => {
      handle.removeEventListener("pointermove", onMove);
      handle.removeEventListener("pointerup", onEnd);
      handle.removeEventListener("pointercancel", onEnd);
      handle.removeEventListener("lostpointercapture", onEnd);
      if (frame) cancelAnimationFrame(frame);
      if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId);
      delete root.dataset.panelResizing;
      setDragging(false);
      commit(latest);
    };
    handle.addEventListener("pointermove", onMove);
    handle.addEventListener("pointerup", onEnd);
    handle.addEventListener("pointercancel", onEnd);
    handle.addEventListener("lostpointercapture", onEnd);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const grow = side === "left" ? "ArrowRight" : "ArrowLeft";
    const shrink = side === "left" ? "ArrowLeft" : "ArrowRight";
    if (e.key !== grow && e.key !== shrink) return;
    e.preventDefault();
    const current = ref.current?.offsetWidth ?? width;
    commit(fit(current + (e.key === grow ? KEY_STEP : -KEY_STEP), roomFor(current)));
  };

  const onDoubleClick = () => {
    const current = ref.current?.offsetWidth ?? width;
    commit(fit(limits.default, roomFor(current)));
  };

  return (
    <aside
      ref={ref}
      aria-label={title}
      className={cn(
        "relative flex h-full min-h-0 shrink-0 flex-col bg-card/40 animate-in fade-in-0 duration-200",
        side === "left" ? "border-r slide-in-from-left-4" : "border-l slide-in-from-right-4"
      )}
      style={{ width }}
    >
      <PanelHeader icon={icon} title={title}>
        {actions}
        <Hint label={hideLabel} shortcut={hideShortcut}>
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={onHide}
            aria-label={hideLabel}
            className="size-7 text-muted-foreground hover:text-foreground"
          >
            <HideIcon className="size-4" />
          </Button>
        </Hint>
      </PanelHeader>

      {error ? (
        <Alert variant="destructive" className="relative mx-2.5 mt-2.5 w-auto shrink-0 py-2 pr-8 text-xs">
          <AlertCircle />
          <AlertDescription className="break-words text-xs">{error}</AlertDescription>
          {onDismissError ? (
            <button
              type="button"
              className="absolute right-1.5 top-1.5 grid size-6 place-items-center rounded text-red-300 outline-none hover:bg-red-500/15 focus-visible:ring-[3px] focus-visible:ring-ring/50"
              onClick={onDismissError}
              aria-label="Dismiss"
            >
              <X className="size-3.5" />
            </button>
          ) : null}
        </Alert>
      ) : null}

      {children}

      <div
        role="separator"
        aria-orientation="vertical"
        aria-label={`Resize ${title.toLowerCase()}`}
        aria-valuenow={width}
        aria-valuemin={limits.min}
        aria-valuemax={limits.max}
        tabIndex={0}
        title="Drag to resize · double-click to reset"
        onPointerDown={onPointerDown}
        onKeyDown={onKeyDown}
        onDoubleClick={onDoubleClick}
        data-dragging={dragging || undefined}
        className={cn(
          "absolute inset-y-0 z-20 w-2 cursor-col-resize touch-none outline-none",
          "after:absolute after:inset-y-0 after:left-1/2 after:w-px after:-translate-x-1/2 after:bg-primary/0 after:transition-colors",
          "hover:after:bg-primary/60 focus-visible:after:bg-primary/60 data-[dragging]:after:w-0.5 data-[dragging]:after:bg-primary",
          side === "left" ? "-right-1" : "-left-1"
        )}
      />
    </aside>
  );
}
