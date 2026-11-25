"use client";

import React, { useState } from "react";
import { Check, CheckCheck, ShieldAlert, X } from "lucide-react";
import type { PermissionRequestPayload } from "@/protocol";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { ApprovalDecision } from "../hooks/use-session-actions";

/** Human-friendly preview of a tool input on the approval card. */
export function formatApprovalInput(input: Record<string, unknown>): string {
  if (!input || typeof input !== "object") return String(input ?? "");
  const args = input as Record<string, unknown>;
  if (typeof args.command === "string") return `$ ${args.command}`;
  if (typeof args.file_path === "string")
    return `${args.file_path}${
      typeof args.content === "string" ? `\n\n${String(args.content).slice(0, 600)}` : ""
    }`;
  if (typeof args.url === "string") return args.url;
  if (typeof args.pattern === "string") return `pattern: ${args.pattern}`;
  try {
    return JSON.stringify(args, null, 2);
  } catch {
    return String(args);
  }
}

/**
 * Inline approval cards. Rendered inside the page's CanvasTopStack,
 * just below the floating pill (D8) — no positioning of their own. Owns the per-request
 * deny-reason drafts; decisions go through the page's decide wrapper
 * (POST /api/permissions/decision).
 */

export interface ApprovalCardsProps {
  approvals: PermissionRequestPayload[];
  onDecide: (approval: PermissionRequestPayload, decision: ApprovalDecision, denyReason?: string) => void;
}

export function ApprovalCards({ approvals, onDecide }: ApprovalCardsProps) {
  const [denyReasons, setDenyReasons] = useState<Record<string, string>>({});

  if (approvals.length === 0) return null;

  return (
    <div className="scrollbar-thin pointer-events-auto flex max-h-[70vh] w-full flex-col gap-2 overflow-y-auto">
      {approvals.map((approval) => (
        <div
          key={approval.requestId}
          role="alertdialog"
          aria-label={`Permission required: ${approval.toolName}`}
          className="shrink-0 rounded-xl border border-amber-400/35 bg-popover/95 p-4 text-popover-foreground shadow-2xl shadow-black/60 backdrop-blur-md animate-in fade-in-0 slide-in-from-top-2 duration-300"
        >
          <div className="flex items-start gap-3">
            <div className="grid size-8 shrink-0 place-items-center rounded-md bg-amber-500/15 text-amber-300">
              <ShieldAlert className="size-4" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <span className="text-sm font-semibold tracking-tight">
                  Permission required: <span className="font-mono">{approval.toolName}</span>
                </span>
                {approval.box ? (
                  <Badge variant="outline" className="h-5 px-1.5 text-[10px] text-blue-200">
                    box: {approval.box}
                  </Badge>
                ) : null}
              </div>
              <div className="mt-0.5 font-mono text-[11px] text-muted-foreground">request {approval.requestId}</div>
            </div>
            <Badge className="shrink-0 border-amber-400/30 bg-amber-500/10 text-[11px] font-medium text-amber-200">
              waiting for your decision
            </Badge>
          </div>

          <pre className="scrollbar-thin mt-3 max-h-44 overflow-auto whitespace-pre-wrap break-words rounded-md border bg-background/80 px-3 py-2.5 font-mono text-xs leading-relaxed text-foreground/90">
            {formatApprovalInput(approval.input)}
          </pre>

          <div className="mt-3 flex flex-wrap items-center gap-2">
            <Input
              value={denyReasons[approval.requestId] || ""}
              onChange={(e) => setDenyReasons((prev) => ({ ...prev, [approval.requestId]: e.target.value }))}
              placeholder="Optional deny reason (returned to the model)…"
              aria-label="Deny reason"
              className="h-8 min-w-40 flex-1 text-xs md:text-xs"
            />
            <Button
              variant="outline"
              size="sm"
              onClick={() => onDecide(approval, "deny", denyReasons[approval.requestId])}
              className="h-8 border-red-400/30 text-red-200 hover:bg-red-500/15 hover:text-red-100"
            >
              <X /> Deny
            </Button>
            <Button variant="secondary" size="sm" onClick={() => onDecide(approval, "allow_once")} className="h-8">
              <Check /> Allow once
            </Button>
            <Button size="sm" onClick={() => onDecide(approval, "allow_always")} className="h-8">
              <CheckCheck /> Always allow
            </Button>
          </div>
        </div>
      ))}
    </div>
  );
}
