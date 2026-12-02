"use client";

import React, { useEffect, useRef, useState } from "react";
import { Loader2, Shield, TriangleAlert } from "lucide-react";
import type { PermissionMode, ToolRule } from "@/agent/permission-store";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { cn } from "@/lib/utils";
import { DrawerShell, SectionLabel } from "@/components/chrome";
import type { PermissionStatePayload } from "../hooks/use-session-actions";

import { MANAGED_TOOL_NAMES } from "@/agent/permission-defaults";

/** Tools the drawer can tri-state (canvas tools are always allowed). */
const MANAGED_TOOLS = MANAGED_TOOL_NAMES;

/** Marks the header button that toggles the drawer (exempt from click-outside). */
export const PERMISSIONS_TOGGLE_ATTR = "data-permissions-toggle";

/** Radio value for "no mode chosen": Claude Code picks, as plain Claude Code does. */
const NOT_CHOSEN = "unset";
type ModeChoice = PermissionMode | typeof NOT_CHOSEN;

const MODES: { id: ModeChoice; label?: string; hint: string }[] = [
  {
    id: NOT_CHOSEN,
    label: "Claude Code's default",
    hint: "Not chosen: your Claude Code settings' defaultMode, else default",
  },
  { id: "default", hint: "Ask before tools that need permission" },
  { id: "acceptEdits", hint: "File edits run without asking" },
  { id: "plan", hint: "Plan only: no edits or commands" },
  { id: "auto", hint: "A classifier approves safe actions; asks when unsure" },
  { id: "bypassPermissions", hint: "⚠ everything except explicit Deny runs without asking" },
];

const RULE_ACTIVE: Record<ToolRule, string> = {
  allow: "bg-emerald-500/20 text-emerald-200 shadow-[inset_0_0_0_1px] shadow-emerald-400/40",
  ask: "bg-amber-500/15 text-amber-200 shadow-[inset_0_0_0_1px] shadow-amber-400/40",
  deny: "bg-red-500/20 text-red-200 shadow-[inset_0_0_0_1px] shadow-red-400/40",
};

/**
 * Permissions drawer: owns its draft (mode/scope/rules) + saving
 * flag; loads via GET /api/permissions on open and saves via PUT — both
 * through the page's typed wrappers. Closes on ✕, Escape or a click
 * outside (D13).
 */

export interface PermissionDrawerProps {
  sessionId: string;
  open: boolean;
  onClose: () => void;
  loadPermissions: () => Promise<PermissionStatePayload | null>;
  savePermissions: (
    scope: "global" | "session",
    mode: PermissionMode | null,
    rules: Record<string, ToolRule>
  ) => Promise<void>;
}

/** The "in effect" line: what Claude Code reported vs. what is chosen. */
export function modeInEffectText(chosen: PermissionMode | undefined, inEffect: string | undefined): string {
  if (!inEffect) {
    return chosen
      ? `Chosen: ${chosen}. Claude Code confirms the mode at the next query.`
      : "Claude Code picks the mode at the next query.";
  }
  if (chosen && chosen !== inEffect) {
    return `In effect: ${inEffect}. Your choice (${chosen}) applies from the next query, if Claude Code can use it.`;
  }
  return `In effect: ${inEffect}${chosen ? "" : " (picked by Claude Code)"}.`;
}

export function PermissionDrawer({ sessionId, open, onClose, loadPermissions, savePermissions }: PermissionDrawerProps) {
  const [permScope, setPermScope] = useState<"global" | "session">("global");
  const [permMode, setPermMode] = useState<ModeChoice>(NOT_CHOSEN);
  const [chosenMode, setChosenMode] = useState<PermissionMode | undefined>(undefined);
  const [modeInEffect, setModeInEffect] = useState<string | undefined>(undefined);
  const [permRules, setPermRules] = useState<Record<string, ToolRule>>({});
  const [permSaving, setPermSaving] = useState(false);

  const refreshPermissions = async () => {
    const data = await loadPermissions();
    if (!data) return;
    const effective = data.effective ?? data.global;
    setPermMode(effective.mode ?? NOT_CHOSEN);
    setChosenMode(effective.mode);
    setModeInEffect(data.modeInEffect);
    setPermRules({ ...effective.rules });
  };

  useEffect(() => {
    if (open) {
      void refreshPermissions();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, sessionId]);

  const handleSave = async () => {
    setPermSaving(true);
    try {
      await savePermissions(permScope, permMode === NOT_CHOSEN ? null : permMode, permRules);
      await refreshPermissions();
    } finally {
      setPermSaving(false);
    }
  };

  // D13: close on Escape and on a click outside the drawer. Clicks on the
  // header Permissions toggle are left to the toggle itself; a click into
  // the canvas iframe never reaches this document, so it is detected as
  // the window losing focus to an iframe.
  const panelRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onCloseRef.current();
    };
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Element | null;
      if (!target || panelRef.current?.contains(target)) return;
      if (target.closest?.(`[${PERMISSIONS_TOGGLE_ATTR}]`)) return;
      onCloseRef.current();
    };
    const onBlur = () => {
      window.setTimeout(() => {
        if (document.activeElement instanceof HTMLIFrameElement) onCloseRef.current();
      }, 0);
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("blur", onBlur);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("blur", onBlur);
    };
  }, [open]);

  if (!open) return null;

  return (
    <DrawerShell
      ref={panelRef}
      role="dialog"
      aria-label="Permissions"
      icon={Shield}
      iconClassName="bg-amber-500/15 text-amber-300"
      title="Permissions"
      description="What the agent may run without asking you first."
      onClose={onClose}
      footer={
        <Button onClick={handleSave} disabled={permSaving} className="w-full">
          {permSaving ? <Loader2 className="animate-spin" /> : null}
          {permSaving ? "Saving…" : "Save permissions"}
        </Button>
      }
    >
      {/* Mode radios */}
      <section className="mb-6">
        <SectionLabel>Permission mode</SectionLabel>
        <p className="mb-2 text-xs text-muted-foreground" data-testid="perm-mode-in-effect">
          {modeInEffectText(chosenMode, modeInEffect)}
        </p>
        <RadioGroup
          name="perm-mode"
          value={permMode}
          onValueChange={(v) => setPermMode(v as ModeChoice)}
          className="gap-1.5"
        >
          {MODES.map(({ id, label, hint }) => {
            const checked = permMode === id;
            const danger = id === "bypassPermissions";
            return (
              <Label
                key={id}
                htmlFor={`perm-mode-${id}`}
                className={cn(
                  "flex cursor-pointer items-start gap-3 rounded-lg border px-3 py-2.5 transition-colors hover:bg-accent/50",
                  checked ? "border-primary/60 bg-primary/10 hover:bg-primary/10" : "border-border"
                )}
              >
                <RadioGroupItem id={`perm-mode-${id}`} value={id} className="mt-0.5" />
                <span className="grid gap-0.5">
                  <span className={cn("text-[13px] font-medium", !label && "font-mono")}>{label ?? id}</span>
                  <span
                    className={cn(
                      "flex items-center gap-1 text-xs font-normal",
                      danger ? "text-red-300" : "text-muted-foreground"
                    )}
                  >
                    {danger ? <TriangleAlert className="size-3" /> : null}
                    {danger ? hint.replace(/^⚠ /, "") : hint}
                  </span>
                </span>
              </Label>
            );
          })}
        </RadioGroup>
      </section>

      {/* Tool tri-state table */}
      <section className="mb-6">
        <SectionLabel>Per-tool rules · canvas tools are always allowed</SectionLabel>
        <div className="divide-y overflow-hidden rounded-lg border">
          {MANAGED_TOOLS.map((tool) => {
            const rule = permRules[tool] ?? "ask";
            return (
              <div key={tool} className="flex items-center justify-between gap-3 px-3 py-1.5 hover:bg-accent/30">
                <span className="font-mono text-[13px]">{tool}</span>
                <div role="group" aria-label={`${tool} rule`} className="inline-flex rounded-md bg-muted/70 p-0.5">
                  {(["allow", "ask", "deny"] as ToolRule[]).map((option) => {
                    const active = rule === option;
                    return (
                      <button
                        key={option}
                        onClick={() => setPermRules((prev) => ({ ...prev, [tool]: option }))}
                        aria-pressed={active}
                        className={cn(
                          "h-6 min-w-12 rounded-[5px] px-2 text-[11px] font-medium capitalize outline-none transition-colors focus-visible:ring-[3px] focus-visible:ring-ring/50",
                          active ? RULE_ACTIVE[option] : "text-muted-foreground hover:text-foreground"
                        )}
                      >
                        {option}
                      </button>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {/* Save scope */}
      <section>
        <SectionLabel>Save target</SectionLabel>
        <RadioGroup
          name="perm-scope"
          value={permScope}
          onValueChange={(v) => setPermScope(v as "global" | "session")}
          className="gap-2.5"
        >
          <Label htmlFor="perm-scope-global" className="flex cursor-pointer items-start gap-3 font-normal">
            <RadioGroupItem id="perm-scope-global" value="global" className="mt-0.5" />
            <span className="grid gap-0.5">
              <span className="text-[13px] font-medium">Global default</span>
              <span className="text-xs text-muted-foreground">
                Persists to <code className="font-mono">~/.claude/web-agent/permissions.json</code>
              </span>
            </span>
          </Label>
          <Label htmlFor="perm-scope-session" className="flex cursor-pointer items-start gap-3 font-normal">
            <RadioGroupItem id="perm-scope-session" value="session" className="mt-0.5" />
            <span className="grid gap-0.5">
              <span className="text-[13px] font-medium">This session only</span>
              <span className="text-xs text-muted-foreground">In-memory, resets on server restart</span>
            </span>
          </Label>
        </RadioGroup>
      </section>
    </DrawerShell>
  );
}
