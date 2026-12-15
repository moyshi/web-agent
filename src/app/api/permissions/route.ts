import { NextResponse } from "next/server";
import { defaultEngine } from "@/agent/engine";
import { requireLoopback } from "@/transport/loopback-auth";
import { jsonError, readJsonObject } from "@/transport/route-helpers";
import type { ToolRule, PermissionMode } from "@/agent/permission-store";

export const dynamic = "force-dynamic";

const MODES: readonly PermissionMode[] = ["default", "acceptEdits", "plan", "auto", "bypassPermissions"];
const RULES: readonly ToolRule[] = ["allow", "ask", "deny"];

/**
 * Permissions API.
 *
 * GET /api/permissions?sessionId=…  → global defaults + session override + effective
 * PUT /api/permissions             → { scope: "global" | "session", sessionId?, mode?, rules? }
 *   - scope "global"  → persists to ~/.claude/web-agent/permissions.json
 *   - scope "session" → in-memory override only (resets on server restart)
 * An unknown mode or rule value is a 400, never stored.
 */
export async function GET(request: Request) {
  const denied = requireLoopback(request);
  if (denied) return denied;

  const sessionId = new URL(request.url).searchParams.get("sessionId") ?? undefined;
  const store = defaultEngine.permissionStore;
  const canonical = sessionId ? defaultEngine.canonical(sessionId) : undefined;
  return NextResponse.json({
    global: store.getGlobal(),
    session: canonical ? store.getSessionOverride(canonical) : undefined,
    effective: canonical ? store.resolveEffective(canonical) : undefined,
    // The mode Claude Code reported for the session's latest query.
    modeInEffect: canonical ? defaultEngine.permissionModeInEffect(canonical) : undefined,
    canvasToolsAlwaysAllowed: true,
  });
}

export async function PUT(request: Request) {
  const denied = requireLoopback(request);
  if (denied) return denied;

  const body = await readJsonObject(request);
  if (body instanceof Response) return body;
  // mode: null = not chosen (Claude Code picks); omitted = unchanged.
  if (body.mode !== undefined && body.mode !== null && !MODES.includes(body.mode as PermissionMode)) {
    return jsonError(`Unknown permission mode: ${String(body.mode)}`, 400);
  }
  const rawRules = body.rules;
  if (
    rawRules !== undefined &&
    (!rawRules || typeof rawRules !== "object" || Array.isArray(rawRules) ||
      !Object.values(rawRules).every((r) => RULES.includes(r as ToolRule)))
  ) {
    return jsonError('rules must map tool names to "allow", "ask" or "deny"', 400);
  }
  const mode = body.mode as PermissionMode | null | undefined;
  const rules = rawRules as Record<string, ToolRule> | undefined;
  const store = defaultEngine.permissionStore;

  if (body.scope !== "session") {
    const next = store.getGlobal();
    if (mode) next.mode = mode;
    else if (body.mode === null) delete next.mode;
    if (rules) next.rules = { ...next.rules, ...rules };
    store.saveGlobal(next);
    if (body.mode !== undefined) defaultEngine.permissionsChanged();
    return NextResponse.json({ status: "saved", scope: "global", global: store.getGlobal() });
  }

  if (typeof body.sessionId !== "string" || !body.sessionId) {
    return jsonError("sessionId required for session scope", 400);
  }
  if (!defaultEngine.resolveSession(body.sessionId)) return jsonError(`Unknown session ${body.sessionId}`, 404);
  const canonical = defaultEngine.canonical(body.sessionId);
  store.setSessionOverride(canonical, { mode, rules });
  if (body.mode !== undefined) defaultEngine.permissionsChanged(canonical);
  return NextResponse.json({
    status: "saved",
    scope: "session",
    session: store.getSessionOverride(canonical),
    effective: store.resolveEffective(canonical),
  });
}
