"use client";

import React, { useEffect, useReducer, useRef } from "react";
import { AlertCircle, Gauge, Loader2, RefreshCw } from "lucide-react";
import type { SDKControlGetContextUsageResponse } from "@anthropic-ai/claude-agent-sdk";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { DrawerShell, Hint, SectionLabel } from "@/components/chrome";

/**
 * Context drawer: the main agent's context-window usage — the same data as
 * Claude Code's /context (SDK `query.getContextUsage()`). Loads on open and
 * on ↻; errors are shown as-is.
 */

type Usage = SDKControlGetContextUsageResponse;
type Category = Usage["categories"][number];

/** Our own palette per row id (the SDK's `color` is a terminal theme key). */
const CATEGORY_COLORS: Record<string, string> = {
  system_prompt: "#A78BFA",
  system_tools: "var(--chart-1)",
  mcp_tools: "#22D3EE",
  mcp_instructions: "var(--chart-3)",
  custom_agents: "var(--chart-5)",
  memory_files: "var(--chart-4)",
  skills: "var(--chart-2)",
  messages: "#34D399",
  autocompact_buffer: "color-mix(in oklch, var(--muted-foreground) 45%, transparent)",
  compact_buffer: "color-mix(in oklch, var(--muted-foreground) 45%, transparent)",
  free_space: "var(--muted)",
};

function colorOf(c: Category): string {
  return (c.id && CATEGORY_COLORS[c.id]) || (c.kind === "free" ? "var(--muted)" : "var(--muted-foreground)");
}

function fmt(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

export interface ContextDrawerProps {
  sessionId: string;
  open: boolean;
  onClose: () => void;
  /** exact=false → fast estimate (~1s); exact=true → per-category token counts (can take ~1 min). */
  loadContextUsage: (exact?: boolean) => Promise<{ usage: Usage } | { error: string }>;
}

/**
 * What the drawer shows — one state, so a reading is always the session's
 * own and its exact/estimate badge belongs to it:
 *  - `shown`: the last reading (kept, dimmed, while a new one loads)
 *  - `loading`: the load in flight (its kind), if any
 *  - `error`: the last load failed
 * Every load has a sequence number: only the newest one's answer is
 * applied (a slow estimate never overwrites a newer reading), and a new
 * session starts empty.
 */
export interface ContextView {
  shown: { usage: Usage; exact: boolean } | null;
  loading: "estimate" | "exact" | null;
  error: string | null;
  seq: number;
}

export const EMPTY_CONTEXT_VIEW: ContextView = { shown: null, loading: null, error: null, seq: 0 };

export type ContextViewEvent =
  | { type: "reset"; seq: number }
  | { type: "load"; seq: number; exact: boolean }
  | { type: "loaded"; seq: number; exact: boolean; result: { usage: Usage } | { error: string } };

export function contextViewReducer(view: ContextView, event: ContextViewEvent): ContextView {
  switch (event.type) {
    case "reset":
      return { ...EMPTY_CONTEXT_VIEW, seq: event.seq };
    case "load":
      return { ...view, loading: event.exact ? "exact" : "estimate", error: null, seq: event.seq };
    case "loaded":
      if (event.seq !== view.seq) return view; // a newer load (or another session) owns the drawer
      return "usage" in event.result
        ? { ...view, shown: { usage: event.result.usage, exact: event.exact }, loading: null, error: null }
        : { ...view, loading: null, error: event.result.error };
  }
}

export function ContextDrawer({ sessionId, open, onClose, loadContextUsage }: ContextDrawerProps) {
  const [view, dispatch] = useReducer(contextViewReducer, EMPTY_CONTEXT_VIEW);
  /** Load sequence: the counter the reducer's `seq` follows. */
  const seqRef = useRef(0);
  const usage = view.shown?.usage ?? null;
  const isExact = view.shown?.exact ?? false;
  const loading = view.loading;
  const error = view.error;

  const refresh = async (exact = false) => {
    const seq = ++seqRef.current;
    dispatch({ type: "load", seq, exact });
    const result = await loadContextUsage(exact);
    dispatch({ type: "loaded", seq, exact, result });
  };

  // Another session's reading is never shown for this one.
  useEffect(() => {
    dispatch({ type: "reset", seq: ++seqRef.current });
  }, [sessionId]);

  useEffect(() => {
    if (open) void refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, sessionId]);

  if (!open) return null;

  const rows = (usage?.categories ?? []).filter((c) => c.tokens > 0 && c.kind !== "deferred");
  const deferred = (usage?.categories ?? []).filter((c) => c.tokens > 0 && c.kind === "deferred");
  const barTotal = usage ? Math.max(usage.maxTokens, 1) : 1;

  return (
    <DrawerShell
      role="dialog"
      aria-label="Context"
      icon={Gauge}
      iconClassName="bg-sky-500/15 text-sky-300"
      title="Context"
      description="The main agent's context window, as in /context."
      onClose={onClose}
      actions={
        <>
          <Hint label="Exact per-category token counts (token-count API — can take up to a minute)">
            <Button variant="outline" size="sm" onClick={() => void refresh(true)} disabled={!!loading} className="h-8">
              Exact count
            </Button>
          </Hint>
          <Hint label="Refresh (estimate)">
            <Button
              variant="ghost"
              size="icon-sm"
              onClick={() => void refresh()}
              disabled={!!loading}
              aria-label="Refresh (estimate)"
            >
              <RefreshCw className={cn("size-4", loading && "animate-spin")} />
            </Button>
          </Hint>
        </>
      }
    >
      {loading && (
        <div className="mb-4 flex items-center gap-2 rounded-md border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
          <Loader2 className="size-3.5 animate-spin" />
          {loading === "exact" ? "Counting exact tokens per category (can take up to a minute)…" : "Measuring context…"}
        </div>
      )}

      {error && (
        <Alert variant="destructive" className="mb-4">
          <AlertCircle />
          <AlertTitle>Couldn&apos;t read the context</AlertTitle>
          <AlertDescription className="whitespace-pre-wrap break-words font-mono text-xs">{error}</AlertDescription>
        </Alert>
      )}

      {!usage && loading && (
        <div className="space-y-5" aria-hidden>
          <div className="space-y-2">
            <Skeleton className="h-8 w-40" />
            <Skeleton className="h-3 w-28" />
            <Skeleton className="h-2.5 w-full rounded-full" />
          </div>
          <div className="space-y-2.5">
            {Array.from({ length: 6 }, (_, i) => (
              <Skeleton key={i} className="h-4" style={{ width: `${90 - i * 9}%` }} />
            ))}
          </div>
        </div>
      )}

      {usage && (
        <div className={cn("transition-opacity", loading && "opacity-60")}>
          <section className="mb-6">
            <div className="flex items-end justify-between gap-3">
              <div>
                <span className="text-3xl font-semibold tracking-tight tabular-nums">{fmt(usage.totalTokens)}</span>
                <span className="ml-1.5 text-sm text-muted-foreground">/ {fmt(usage.maxTokens)} tokens</span>
              </div>
              <span className="pb-1 text-lg font-semibold tabular-nums text-sky-300">
                {Math.round(usage.percentage)}%
              </span>
            </div>
            <div className="mt-1.5 flex items-center gap-2">
              <span className="font-mono text-[11px] text-muted-foreground">{usage.model}</span>
              <Badge variant="outline" className="h-5 px-1.5 text-[10px] font-medium text-muted-foreground">
                {isExact ? "exact count" : "estimate"}
              </Badge>
            </div>
            <div className="mt-3 flex h-2.5 gap-px overflow-hidden rounded-full bg-muted">
              {rows.map((c) => (
                <div
                  key={c.id ?? c.name}
                  title={`${c.name}: ${fmt(c.tokens)}`}
                  className="h-full first:rounded-l-full"
                  style={{ width: `${(c.tokens / barTotal) * 100}%`, backgroundColor: colorOf(c) }}
                />
              ))}
            </div>
          </section>

          <section className="mb-6">
            <SectionLabel>By category</SectionLabel>
            <div className="space-y-0.5">
              {rows.map((c) => (
                <div
                  key={c.id ?? c.name}
                  className="flex items-center gap-2.5 rounded-md px-1.5 py-1 text-[13px] hover:bg-accent/40"
                >
                  <span
                    className={cn("size-2.5 shrink-0 rounded-[3px]", c.kind === "free" && "ring-1 ring-inset ring-border")}
                    style={{ backgroundColor: colorOf(c) }}
                  />
                  <span className="flex-1 text-foreground/90">{c.name}</span>
                  <span className="font-mono text-xs tabular-nums">{fmt(c.tokens)}</span>
                  <span className="w-12 text-right font-mono text-xs tabular-nums text-muted-foreground">
                    {((c.tokens / barTotal) * 100).toFixed(1)}%
                  </span>
                </div>
              ))}
            </div>
            {deferred.length > 0 && (
              <div className="mt-2 text-xs text-muted-foreground">
                Not in window (deferred): {deferred.map((c) => `${c.name} ${fmt(c.tokens)}`).join(" · ")}
              </div>
            )}
          </section>

          {usage.memoryFiles.length > 0 && (
            <section className="mb-6">
              <SectionLabel>Memory files</SectionLabel>
              <div className="space-y-0.5">
                {usage.memoryFiles.map((f) => (
                  <div key={f.path} className="flex gap-3 rounded-md px-1.5 py-1 text-xs hover:bg-accent/40">
                    <span
                      title={f.path}
                      className="flex-1 truncate text-left font-mono text-foreground/85 [direction:rtl]"
                    >
                      {f.path}
                    </span>
                    <span className="font-mono tabular-nums">{fmt(f.tokens)}</span>
                  </div>
                ))}
              </div>
            </section>
          )}

          {usage.mcpTools.length > 0 && (
            <section>
              <SectionLabel>MCP tools</SectionLabel>
              <div className="space-y-0.5">
                {[...usage.mcpTools]
                  .sort((a, b) => b.tokens - a.tokens)
                  .map((t) => (
                    <div key={t.name} className="flex gap-3 rounded-md px-1.5 py-1 text-xs hover:bg-accent/40">
                      <span className="flex-1 break-all font-mono text-foreground/85">
                        {t.name}
                        {t.isLoaded === false ? <span className="text-muted-foreground"> (deferred)</span> : ""}
                      </span>
                      <span className="font-mono tabular-nums">{fmt(t.tokens)}</span>
                    </div>
                  ))}
              </div>
            </section>
          )}
        </div>
      )}
    </DrawerShell>
  );
}
