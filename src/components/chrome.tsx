"use client";

/**
 * Small building blocks shared by the app chrome (header, side panels,
 * drawers) on top of the UI kit. Visual only: no state, no data.
 */

import * as React from "react";
import { X, type LucideIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

/** Tooltip around one trigger element (the child must accept a ref). */
export function Hint({
  label,
  shortcut,
  side = "bottom",
  children,
}: {
  label: React.ReactNode;
  shortcut?: string;
  side?: "top" | "right" | "bottom" | "left";
  children: React.ReactElement;
}) {
  return (
    <Tooltip delayDuration={350}>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent side={side} className="flex max-w-xs items-center gap-2">
        <span>{label}</span>
        {shortcut ? <Kbd>{shortcut}</Kbd> : null}
      </TooltipContent>
    </Tooltip>
  );
}

export function Kbd({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <kbd
      className={cn(
        "inline-flex h-4.5 items-center rounded border border-border bg-muted px-1 font-sans text-[10px] font-medium text-muted-foreground",
        className
      )}
    >
      {children}
    </kbd>
  );
}

export type DotTone = "idle" | "working" | "waiting" | "approval" | "stopped" | "error" | "success" | "none";

const DOT: Record<DotTone, string> = {
  idle: "bg-muted-foreground/60",
  working: "bg-blue-400",
  waiting: "bg-emerald-400",
  approval: "bg-amber-400",
  stopped: "bg-muted-foreground/60",
  error: "bg-red-400",
  success: "bg-emerald-400",
  none: "bg-transparent",
};

/** 6–8px status dot; `pulse` breathes (working states). */
export function StatusDot({
  tone,
  pulse,
  className,
  ...props
}: { tone: DotTone; pulse?: boolean } & React.ComponentProps<"span">) {
  return (
    <span
      className={cn("inline-block size-1.5 shrink-0 rounded-full", DOT[tone], pulse && "animate-wa-pulse", className)}
      {...props}
    />
  );
}

/** Title row of the side panels (Sessions, Activity): same height and look. */
export function PanelHeader({
  icon: Icon,
  title,
  children,
}: {
  icon: LucideIcon;
  title: string;
  children?: React.ReactNode;
}) {
  return (
    <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b px-3">
      <div className="flex min-w-0 items-center gap-2 text-[13px] font-semibold tracking-tight">
        <Icon className="size-4 text-muted-foreground" />
        {title}
      </div>
      <div className="flex items-center gap-1">{children}</div>
    </div>
  );
}

/**
 * Shell of the in-canvas drawers (Permissions, Context): pinned header with
 * icon / title / description / actions + ✕, scrolling body, optional pinned
 * footer. Positioning and open/close stay with the caller.
 */
export const DrawerShell = React.forwardRef<
  HTMLDivElement,
  {
    icon: LucideIcon;
    iconClassName?: string;
    title: string;
    description?: string;
    actions?: React.ReactNode;
    footer?: React.ReactNode;
    onClose: () => void;
    children: React.ReactNode;
  } & Omit<React.ComponentProps<"div">, "title">
>(function DrawerShell(
  { icon: Icon, iconClassName, title, description, actions, footer, onClose, children, className, ...props },
  ref
) {
  return (
    <div
      ref={ref}
      className={cn(
        "absolute inset-y-0 right-0 z-[55] flex w-[min(440px,100%)] flex-col border-l bg-popover text-popover-foreground shadow-2xl shadow-black/50",
        "animate-in fade-in-0 slide-in-from-right-8 duration-200 ease-out",
        className
      )}
      {...props}
    >
      <div className="flex shrink-0 items-start gap-3 border-b px-5 py-4">
        <div className={cn("grid size-8 shrink-0 place-items-center rounded-md bg-muted", iconClassName)}>
          <Icon className="size-4" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="text-sm font-semibold leading-tight tracking-tight">{title}</div>
          {description ? <div className="mt-1 text-xs text-muted-foreground">{description}</div> : null}
        </div>
        <div className="flex items-center gap-1">
          {actions}
          <Button variant="ghost" size="icon-sm" onClick={onClose} aria-label="Close">
            <X />
          </Button>
        </div>
      </div>
      <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto px-5 py-4">{children}</div>
      {footer ? <div className="shrink-0 border-t px-5 py-3">{footer}</div> : null}
    </div>
  );
});

/** Uppercase micro-heading used inside drawers. */
export function SectionLabel({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <div className={cn("mb-2 text-[11px] font-medium uppercase tracking-wider text-muted-foreground", className)}>
      {children}
    </div>
  );
}
