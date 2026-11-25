import { NextResponse } from "next/server";
import { defaultEngine } from "@/agent/engine";
import { defaultSessionManager } from "@/agent/session-store";
import { validateLoopbackRequest } from "@/transport/loopback-auth";
import { NotFoundError } from "@/shared/errors";
import { parseModelPick, startModelPrefs, writeModelPrefs } from "@/agent/claude-settings";
import { getCurrentWorkspace, setCurrentWorkspace } from "@/agent/app-prefs";
import { themeForNewSession } from "@/agent/theme-service";

export const dynamic = "force-dynamic";

/**
 * Sessions list comes from the SDK transcript store — no custom DB.
 * POST keeps only the runtime actions the slim header needs.
 */
export async function GET(request: Request) {
  const check = validateLoopbackRequest(request);
  if (!check.authenticated) {
    return NextResponse.json({ error: check.reason }, { status: 403 });
  }

  try {
    const sessions = await defaultEngine.runner.listWorkspaceSessions(getCurrentWorkspace());
    return NextResponse.json({ sessions, source: "sdk" });
  } catch (err) {
    // Transcripts unreadable (fresh install, Claude Code absent) → empty list.
    return NextResponse.json({
      sessions: [],
      source: "sdk",
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

export async function POST(request: Request) {
  const check = validateLoopbackRequest(request);
  if (!check.authenticated) {
    return NextResponse.json({ error: check.reason }, { status: 403 });
  }

  try {
    const body = await request.json();
    const action = body.action || "";

    switch (action) {
      case "new": {
        // The session page is about to load: build the sidebar's list now, in the background.
        defaultEngine.startSessionIndex();
        // Warm the login check (~740 ms probe) so the session page's own
        // GET /api/auth finds it cached or in flight. Not awaited: launch
        // never waits for it. A failure surfaces on that page's request,
        // so it is only swallowed here.
        defaultEngine.runner.cachedAuthStatus().catch(() => {});
        // A fresh session gets its permanent id now: a UUID that the first
        // turn hands to the SDK (`options.sessionId`), so it never changes.
        // The sidecar persists immediately (part ③).
        // Model/effort: the start screen's pick (remembered in Claude Code's
        // settings.json, like `/model`), else ANTHROPIC_MODEL / what is
        // already remembered (Claude Code's order).
        const picked = "model" in body || "effort" in body;
        const pick = picked ? parseModelPick(body) : startModelPrefs();
        if (picked) writeModelPrefs(pick);
        const workspacePath = body.workspacePath || getCurrentWorkspace();
        const session = defaultSessionManager.createSession({
          workspacePath,
          ...pick,
          // Canvas theme: the last picked one (changeable until the first message).
          theme: themeForNewSession(workspacePath),
        });
        setCurrentWorkspace(session.workspacePath);
        return NextResponse.json({ session });
      }

      case "interrupt": {
        if (!body.sessionId) {
          return NextResponse.json({ error: "Missing sessionId" }, { status: 400 });
        }
        const session = defaultEngine.interruptSession(body.sessionId);
        return NextResponse.json({ session });
      }

      case "interrupt_all": {
        if (!body.sessionId) {
          return NextResponse.json({ error: "Missing sessionId" }, { status: 400 });
        }
        const session = defaultEngine.interruptAll(body.sessionId);
        return NextResponse.json({ session });
      }

      case "interrupt_box": {
        if (!body.sessionId || typeof body.box !== "string" || !body.box) {
          return NextResponse.json({ error: "Missing sessionId or box" }, { status: 400 });
        }
        const session = defaultEngine.interruptBox(body.sessionId, body.box);
        return NextResponse.json({ session });
      }

      case "set_model": {
        if (!body.sessionId) {
          return NextResponse.json({ error: "Missing sessionId" }, { status: 400 });
        }
        let pick;
        try {
          pick = parseModelPick(body);
        } catch (err) {
          return NextResponse.json({ error: (err as Error).message }, { status: 400 });
        }
        const session = await defaultEngine.changeModel(body.sessionId, pick);
        return NextResponse.json({ session });
      }

      default:
        return NextResponse.json({ error: `Unknown action: ${action}` }, { status: 400 });
    }
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: err instanceof NotFoundError ? 404 : 500 }
    );
  }
}