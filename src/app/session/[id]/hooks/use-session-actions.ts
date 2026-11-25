"use client";

import { useCallback } from "react";
import { useRouter } from "next/navigation";
import type { PermissionRequestPayload } from "@/protocol";
import type { PermissionMode, ToolRule } from "@/agent/permission-store";
import type { SDKControlGetContextUsageResponse } from "@anthropic-ai/claude-agent-sdk";
import type { ModelPick } from "@/components/ModelPicker";
import { pageId } from "./page-id";

/**
 * Typed POST wrappers for the session page — 1:1 with the old inline
 * handlers. Navigation (fork/new → /session/<id>) uses the router; every
 * wrapper swallows transport errors exactly like the page did.
 */

export interface PermissionStatePayload {
  global: { mode: PermissionMode; rules: Record<string, ToolRule> };
  session?: { mode?: PermissionMode; rules?: Record<string, ToolRule> };
  effective?: { mode: PermissionMode; rules: Record<string, ToolRule> };
}

async function postJson(url: string, body: unknown): Promise<Record<string, any>> {
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return await res.json().catch(() => ({}));
  } catch (err) {
    console.error("POST failed:", url, err);
    return {};
  }
}

export type ApprovalDecision = "allow_once" | "allow_always" | "deny";

export function useSessionActions(sessionId: string) {
  const router = useRouter();

  const interrupt = useCallback(
    async () => {
      await postJson("/api/sessions", { action: "interrupt", sessionId });
    },
    [sessionId]
  );

  /** ⛔ Interrupt All: main agent + every sub-agent; session stays resumable. */
  const interruptAll = useCallback(
    async () => {
      await postJson("/api/sessions", { action: "interrupt_all", sessionId });
    },
    [sessionId]
  );

  /** ■ Stop one sub-agent (box) — main and other boxes keep running. */
  const interruptBox = useCallback(
    async (box: string) => {
      await postJson("/api/sessions", { action: "interrupt_box", sessionId, box });
    },
    [sessionId]
  );

  /**
   * Activity panel composer: a typed message to the main agent (box
   * omitted) or one sub-agent. Steers when busy, else a new turn.
   * Returns the server's error text, or null when accepted.
   */
  const sendMessage = useCallback(
    async (text: string, box?: string): Promise<string | null> => {
      try {
        const res = await fetch("/api/chat", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sessionId, text, ...(box ? { box } : {}) }),
        });
        if (res.ok) return null;
        const data = await res.json().catch(() => ({}));
        return data.error || `HTTP ${res.status}`;
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      }
    },
    [sessionId]
  );

  const fork = useCallback(async () => {
    try {
      const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/fork`, {
        method: "POST",
      });
      if (res.ok) {
        const data = await res.json();
        if (data.sessionId) {
          router.push(`/session/${data.sessionId}`);
        }
      }
    } catch (err) {
      console.error("Fork failed:", err);
    }
  }, [sessionId, router]);

  const newSession = useCallback(
    async (workspacePath?: string) => {
      const data = await postJson("/api/sessions", {
        action: "new",
        ...(workspacePath ? { workspacePath } : {}),
      });
      if (data?.session?.sessionId) {
        router.push(`/session/${data.session.sessionId}`);
      }
    },
    []
  );

  const setModel = useCallback(
    async (pick: ModelPick) => {
      await postJson("/api/sessions", { action: "set_model", sessionId, ...pick });
    },
    [sessionId]
  );

  /** Open the active workspace folder in the OS file explorer. */
  const openWorkspace = useCallback(async () => {
    try {
      const res = await fetch("/api/system/open-workspace", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId }),
      });
      if (!res.ok) {
        console.error("open-workspace failed:", await res.text());
      }
    } catch (err) {
      console.error("Failed to open workspace:", err);
    }
  }, [sessionId]);

  const loadPermissions = useCallback(async (): Promise<PermissionStatePayload | null> => {
    try {
      const res = await fetch(`/api/permissions?sessionId=${encodeURIComponent(sessionId)}`);
      return (await res.json()) as PermissionStatePayload;
    } catch (err) {
      console.error("Failed to load permissions:", err);
      return null;
    }
  }, [sessionId]);

  const savePermissions = useCallback(
    async (scope: "global" | "session", mode: PermissionMode, rules: Record<string, ToolRule>) => {
      try {
        await fetch("/api/permissions", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            scope,
            sessionId: scope === "session" ? sessionId : undefined,
            mode,
            rules,
          }),
        });
      } finally {
        // callers refresh via loadPermissions in their own finally
      }
    },
    [sessionId]
  );

  /** /context breakdown for the main agent. Errors are returned, not swallowed. */
  const loadContextUsage = useCallback(async (exact = false): Promise<
    { usage: SDKControlGetContextUsageResponse } | { error: string }
  > => {
    try {
      const res = await fetch(
        `/api/sessions/${encodeURIComponent(sessionId)}/context${exact ? "?detail=full" : ""}`
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.usage) return { error: data.error || `HTTP ${res.status}` };
      return { usage: data.usage as SDKControlGetContextUsageResponse };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }, [sessionId]);

  const decide = useCallback(
    async (approval: PermissionRequestPayload, decision: ApprovalDecision, denyReason?: string) => {
      await postJson("/api/permissions/decision", {
        sessionId,
        pageId: pageId(),
        requestId: approval.requestId,
        decision,
        reason: decision === "deny" ? denyReason || "Denied by user" : undefined,
      });
    },
    [sessionId]
  );

  return {
    interrupt,
    interruptAll,
    interruptBox,
    sendMessage,
    fork,
    newSession,
    setModel,
    openWorkspace,
    loadPermissions,
    savePermissions,
    loadContextUsage,
    decide,
  };
}

export type SessionActions = ReturnType<typeof useSessionActions>;
