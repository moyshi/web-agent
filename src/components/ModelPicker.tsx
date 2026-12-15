"use client";

import React, { useEffect, useRef, useState } from "react";
import { AlertCircle, Check, ChevronDown, Cpu, Loader2, Plus } from "lucide-react";
import { Input } from "@/components/ui/input";
import {
  effortForModel,
  effortLevelsFor,
  findModel,
  initialCursor,
  moveCursor,
  pickAtCursor,
  pickFor,
  pickLabel,
  type MenuCursor,
  type ModelInfo,
  type ModelPick,
} from "@/lib/models";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import { Hint } from "@/components/chrome";

export type { ModelPick };

interface ModelPickerProps {
  value: ModelPick;
  onChange: (pick: ModelPick) => void;
  /** Compact header variant (session page) or large variant (start screen). */
  size?: "sm" | "md";
  /**
   * Whose model list: `{ session }` (that session's folder). None = the
   * start screen's folder. A project's settings.json env can point at
   * another gateway, so the list is per folder.
   */
  scope?: { session?: string };
}

function modelsUrl(scope: ModelPickerProps["scope"]): string {
  return scope?.session ? `/api/models?${new URLSearchParams({ session: scope.session }).toString()}` : "/api/models";
}

/**
 * Claude Code–style model + effort picker, shared by the start screen and
 * the session header: ONE dropdown. Every model is listed with its own
 * effort chips inline underneath (only the SDK's `supportedEffortLevels`;
 * no chips when it has none). A chip picks model + effort; a model name
 * picks that model on auto effort. Models come from the SDK
 * (`supportedModels()` via /api/models) + the custom ids added in Settings
 * or with the "+ Add model" row at the bottom (saved, then selected).
 *
 * Popover (Radix) handles placement, outside click and Escape; the roving
 * model/chip cursor stays ours (focus stays on the trigger, keys bubble to
 * the root through the portal).
 */
export function ModelPicker({ value, onChange, size = "md", scope }: ModelPickerProps) {
  const url = modelsUrl(scope);
  const [models, setModels] = useState<ModelInfo[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [cursor, setCursor] = useState<MenuCursor>({ row: 0, chip: -1 });
  const buttonRef = useRef<HTMLButtonElement>(null);
  /** "+ Add model" row: null = closed, else the id being typed. */
  const [adding, setAdding] = useState<string | null>(null);
  const [addError, setAddError] = useState<string | null>(null);
  const [addBusy, setAddBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setModels(null);
    setError(null);
    fetch(url)
      .then(async (r) => {
        const data = (await r.json().catch(() => ({}))) as { models?: ModelInfo[]; error?: string };
        if (cancelled) return;
        if (r.ok && Array.isArray(data.models)) setModels(data.models);
        else setError(data.error || `HTTP ${r.status}`);
      })
      .catch((err) => !cancelled && setError(err instanceof Error ? err.message : String(err)));
    return () => {
      cancelled = true;
    };
  }, [url]);

  /** Saves a custom model id (Settings' list), reloads the list, selects it. */
  const addModel = async () => {
    const id = (adding ?? "").trim();
    if (!id || addBusy) return;
    setAddBusy(true);
    setAddError(null);
    try {
      const res = await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ customModels: { add: id } }),
      });
      const saved = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(saved.error || `HTTP ${res.status}`);
      const r = await fetch(url);
      const data = (await r.json().catch(() => ({}))) as { models?: ModelInfo[]; error?: string };
      if (!r.ok || !Array.isArray(data.models)) throw new Error(data.error || `HTTP ${r.status}`);
      setModels(data.models);
      setAdding(null);
      choose(pickFor(id));
    } catch (err) {
      setAddError(err instanceof Error ? err.message : String(err));
    } finally {
      setAddBusy(false);
    }
  };

  const sm = size === "sm";
  const triggerClass = sm
    ? "h-8 max-w-[220px] gap-1.5 px-2.5 text-xs font-medium"
    : "h-10 w-full flex-1 justify-between gap-2 px-3 text-sm font-medium";

  if (error) {
    return (
      <Hint label={error}>
        <span
          tabIndex={0}
          className={cn(
            "inline-flex items-center gap-1.5 truncate rounded-md border border-red-400/30 bg-red-500/10 text-red-200 outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50",
            sm ? "h-8 max-w-[220px] px-2.5 text-xs" : "h-10 px-3 text-sm"
          )}
        >
          <AlertCircle className="size-3.5 shrink-0" />
          <span className="truncate">Models unavailable: {error}</span>
        </span>
      </Hint>
    );
  }
  if (!models) {
    return (
      <Button
        type="button"
        variant="outline"
        disabled
        className={cn(triggerClass, "text-muted-foreground")}
        title="Loading models from Claude Code…"
      >
        <Loader2 className="size-3.5 animate-spin" />
        Loading models…
      </Button>
    );
  }

  const selectedRow = findModel(models, value.model);
  const selectedEffort = effortForModel(selectedRow, value.effort);

  const choose = (pick: ModelPick) => {
    onChange(pick);
    setOpen(false);
    buttonRef.current?.focus();
  };

  const onOpenChange = (next: boolean) => {
    if (next) setCursor(initialCursor(models, value));
    else {
      setAdding(null);
      setAddError(null);
    }
    setOpen(next);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (!open) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        setCursor(initialCursor(models, value));
        setOpen(true);
      }
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      setOpen(false);
      buttonRef.current?.focus();
    } else if (e.key === "Enter") {
      e.preventDefault();
      const pick = pickAtCursor(models, cursor);
      if (pick) choose(pick);
    } else if (["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight"].includes(e.key)) {
      e.preventDefault();
      setCursor(moveCursor(models, cursor, e.key));
    }
  };

  return (
    <span onKeyDown={onKeyDown} className={cn("relative inline-flex", !sm && "flex-1")}>
      <Popover open={open} onOpenChange={onOpenChange}>
        <PopoverTrigger asChild>
          <Button
            ref={buttonRef}
            type="button"
            variant="outline"
            aria-haspopup="menu"
            aria-expanded={open}
            title="Model and effort"
            className={cn(triggerClass, "data-[state=open]:bg-accent")}
          >
            <Cpu className="size-3.5 text-muted-foreground" />
            <span className="min-w-0 flex-1 truncate text-left">{pickLabel(models, value)}</span>
            <ChevronDown
              className={cn("size-3.5 text-muted-foreground transition-transform duration-150", open && "rotate-180")}
            />
          </Button>
        </PopoverTrigger>

        <PopoverContent
          role="menu"
          align="start"
          // Focus stays on the trigger: the cursor is driven by our key handler.
          onOpenAutoFocus={(e) => e.preventDefault()}
          onCloseAutoFocus={(e) => e.preventDefault()}
          className={cn(
            "scrollbar-thin max-h-[min(60vh,var(--radix-popover-content-available-height))] overflow-y-auto p-1",
            sm ? "w-72" : "w-(--radix-popover-trigger-width) min-w-72"
          )}
        >
          <div className="px-2 pb-1.5 pt-1 text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
            Model · effort
          </div>
          {models.map((m, rowIndex) => {
            const isSelected = m === selectedRow;
            const levels = effortLevelsFor(m);
            const nameFocused = cursor.row === rowIndex && cursor.chip === -1;
            return (
              <div key={m.value} className={cn("rounded-md py-0.5", isSelected && "bg-accent/40")}>
                <button
                  type="button"
                  role="menuitemradio"
                  aria-checked={isSelected}
                  tabIndex={-1}
                  title={m.description}
                  onMouseEnter={() => setCursor({ row: rowIndex, chip: -1 })}
                  onClick={() => choose(pickFor(m.value))}
                  className={cn(
                    "flex w-full items-center justify-between gap-3 rounded-md px-2 py-1.5 text-left text-[13px] font-medium outline-none transition-colors",
                    nameFocused && "bg-accent"
                  )}
                >
                  <span className="min-w-0">
                    <span className="block truncate">{m.displayName}</span>
                    {m.description ? (
                      <span className="block truncate text-[11px] font-normal text-muted-foreground">
                        {m.description}
                      </span>
                    ) : null}
                  </span>
                  <Check className={cn("size-4 shrink-0 text-blue-400", !isSelected && "invisible")} />
                </button>
                {levels.length > 0 && (
                  <div className="flex flex-wrap gap-1 px-2 pb-1.5 pt-0.5">
                    {levels.map((l, chipIndex) => {
                      const lit = isSelected && selectedEffort === l;
                      const focused = cursor.row === rowIndex && cursor.chip === chipIndex;
                      return (
                        <button
                          key={l}
                          type="button"
                          role="menuitemradio"
                          aria-checked={lit}
                          tabIndex={-1}
                          title={`${m.displayName} · ${l}`}
                          onMouseEnter={() => setCursor({ row: rowIndex, chip: chipIndex })}
                          onClick={() => choose(pickFor(m.value, l))}
                          className={cn(
                            "h-5 rounded-full border px-2 text-[11px] font-medium outline-none transition-colors",
                            lit
                              ? "border-primary bg-primary/25 text-foreground"
                              : focused
                                ? "border-input bg-accent text-foreground"
                                : "border-border text-muted-foreground"
                          )}
                        >
                          {l}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
          <div className="mt-1 border-t pt-1">
            {adding === null ? (
              <button
                type="button"
                tabIndex={-1}
                data-testid="model-picker-add"
                onClick={() => setAdding("")}
                className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground"
              >
                <Plus className="size-3.5" /> Add model
              </button>
            ) : (
              <form
                className="space-y-1 px-1 py-1"
                onSubmit={(e) => {
                  e.preventDefault();
                  void addModel();
                }}
              >
                <div className="flex gap-1">
                  <Input
                    autoFocus
                    aria-label="Model id to add"
                    placeholder="Model id, e.g. z-ai/glm-5.3"
                    spellCheck={false}
                    value={adding}
                    disabled={addBusy}
                    onChange={(e) => setAdding(e.target.value)}
                    // Typing keys are the input's: the menu's arrow/Enter handler stays out.
                    onKeyDown={(e) => {
                      if (e.key !== "Escape") e.stopPropagation();
                    }}
                    className="h-8 text-xs"
                  />
                  <Button type="submit" size="sm" disabled={addBusy || !adding.trim()}>
                    {addBusy ? <Loader2 className="animate-spin" /> : "Add"}
                  </Button>
                </div>
                {addError && <p className="px-1 text-[11px] text-destructive">{addError}</p>}
              </form>
            )}
          </div>
        </PopoverContent>
      </Popover>
    </span>
  );
}
