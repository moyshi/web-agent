import { NextResponse } from "next/server";
import { defaultEngine } from "@/agent/engine";
import { validateLoopbackRequest } from "@/transport/loopback-auth";
import type { ToolRule, PermissionMode } from "@/agent/permission-store";

export const dynamic = "force-dynamic";

/**
 * Permissions API.
 *
 * GET /api/permissions?sessionId=…  → global defaults + session override + effective
 * PUT /api/permissions             → { scope: "global" | "session", sessionId?, mode?, rules? }
 *   - scope "global"  → persists to ~/.claude/web-agent/permissions.json
 *   - scope "session" → in-memory override only (resets on server restart)
 */
export async function GET(request: Request) {
  const check = validateLoopbackRequest(request);
  if (!check.authenticated) {
    return NextResponse.json({ error: check.reason }, { status: 403 });
  }

  const { searchParams } = new URL(request.url);
  const sessionId = searchParams.get("sessionId") ?? undefined;
  const store = defaultEngine.permissionStore;

  const canonical = sessionId ? defaultEngine.canonical(sessionId) : undefined;
  return NextResponse.json({
    global: store.getGlobal(),
    session: canonical ? store.getSessionOverride(canonical) : undefined,
    effective: canonical ? store.resolveEffective(canonical) : undefined,
    canvasToolsAlwaysAllowed: true,
  });
}

export async function PUT(request: Request) {
  const check = validateLoopbackRequest(request);
  if (!check.authenticated) {
    return NextResponse.json({ error: check.reason }, { status: 403 });
  }

  let body: {
    scope?: "global" | "session";
    sessionId?: string;
    mode?: PermissionMode;
    rules?: Record<string, ToolRule>;
  } = {};
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const store = defaultEngine.permissionStore;
  const scope = body.scope === "session" ? "session" : "global";

  if (scope === "global") {
    const next = store.getGlobal();
    if (body.mode) next.mode = body.mode;
    if (body.rules) next.rules = { ...next.rules, ...body.rules };
    store.saveGlobal(next);
    return NextResponse.json({ status: "saved", scope, global: store.getGlobal() });
  }

  if (!body.sessionId) {
    return NextResponse.json({ error: "sessionId required for session scope" }, { status: 400 });
  }
  const canonical = defaultEngine.canonical(body.sessionId);
  store.setSessionOverride(canonical, { mode: body.mode, rules: body.rules });
  return NextResponse.json({
    status: "saved",
    scope,
    session: store.getSessionOverride(canonical),
    effective: store.resolveEffective(canonical),
  });
}
