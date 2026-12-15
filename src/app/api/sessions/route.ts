import fs from "fs";
import path from "path";
import { NextResponse } from "next/server";
import { defaultEngine } from "@/agent/engine";
import { defaultSessionManager } from "@/agent/session-store";
import { requireLoopback } from "@/transport/loopback-auth";
import { errorMessage, errorResponse, jsonError, nonEmptyString, readJsonObject } from "@/transport/route-helpers";
import { parseModelPick, startModelPrefs, writeModelPrefs } from "@/agent/claude-settings";
import { settingsLevelFiles } from "@/agent/settings-levels";
import { getCurrentWorkspace, setCurrentWorkspace } from "@/agent/app-prefs";
import { themeForNewSession } from "@/agent/theme-service";

export const dynamic = "force-dynamic";

/**
 * Sessions list comes from the SDK transcript store — no custom DB.
 * POST keeps only the runtime actions the slim header needs.
 */
export async function GET(request: Request) {
  const denied = requireLoopback(request);
  if (denied) return denied;

  try {
    const sessions = await defaultEngine.runner.listWorkspaceSessions(getCurrentWorkspace());
    return NextResponse.json({ sessions, source: "sdk" });
  } catch (err) {
    // Transcripts unreadable (fresh install, Claude Code absent) → empty list.
    return NextResponse.json({ sessions: [], source: "sdk", error: errorMessage(err) });
  }
}

/** A new session's folder: absent → the current one; else an existing absolute directory. */
function parseWorkspacePath(raw: unknown): string {
  if (raw === undefined || raw === null || raw === "") return getCurrentWorkspace();
  if (typeof raw !== "string" || !path.isAbsolute(raw)) throw new Error("workspacePath must be an absolute folder path");
  if (!fs.statSync(raw, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`Not a folder: ${raw}`);
  return raw;
}

/** The actions on an existing session (they need its id). */
const SESSION_ACTIONS = new Set(["interrupt", "interrupt_all", "interrupt_box", "set_model"]);

export async function POST(request: Request) {
  const denied = requireLoopback(request);
  if (denied) return denied;

  const body = await readJsonObject(request);
  if (body instanceof Response) return body;
  const action = body.action;
  const sessionId = nonEmptyString(body.sessionId);
  if (typeof action === "string" && SESSION_ACTIONS.has(action) && !sessionId) {
    return jsonError("Missing sessionId", 400);
  }

  try {
    switch (action) {
      case "new": {
        let workspacePath: string;
        let pick;
        try {
          workspacePath = parseWorkspacePath(body.workspacePath);
          // Model/effort: the start screen's pick (remembered in Claude Code's
          // settings.json, like `/model`), else ANTHROPIC_MODEL / what is
          // already remembered (Claude Code's order).
          pick = "model" in body || "effort" in body ? parseModelPick(body) : undefined;
        } catch (err) {
          return errorResponse(err, 400);
        }
        // The session page is about to load: build the sidebar's list now, in the background.
        defaultEngine.startSessionIndex();
        // Warm the login check (~740 ms probe) so the session page's own
        // GET /api/auth finds it cached or in flight. Not awaited: launch
        // never waits for it. A failure surfaces on that page's request,
        // so it is only swallowed here.
        defaultEngine.runner.cachedAuthStatus({ folder: workspacePath }).catch(() => {});
        if (pick) writeModelPrefs(pick);
        // A fresh session gets its permanent id now: a UUID that the first
        // turn hands to the SDK (`options.sessionId`), so it never changes.
        // The sidecar persists immediately (part ③).
        const session = defaultSessionManager.createSession({
          workspacePath,
          ...(pick ?? startModelPrefs(process.env, settingsLevelFiles(workspacePath))),
          // Canvas theme: the last picked one (changeable until the first message).
          theme: themeForNewSession(workspacePath),
        });
        setCurrentWorkspace(session.workspacePath);
        return NextResponse.json({ session });
      }

      case "interrupt":
        return NextResponse.json({ session: defaultEngine.interruptSession(sessionId!) });

      case "interrupt_all":
        return NextResponse.json({ session: await defaultEngine.interruptAll(sessionId!) });

      case "interrupt_box": {
        const box = nonEmptyString(body.box);
        if (!box) return jsonError("Missing sessionId or box", 400);
        return NextResponse.json({ session: defaultEngine.interruptBox(sessionId!, box) });
      }

      case "set_model": {
        let pick;
        try {
          pick = parseModelPick(body);
        } catch (err) {
          return errorResponse(err, 400);
        }
        return NextResponse.json({ session: await defaultEngine.changeModel(sessionId!, pick) });
      }

      default:
        return jsonError(`Unknown action: ${String(action ?? "")}`, 400);
    }
  } catch (err) {
    return errorResponse(err);
  }
}
