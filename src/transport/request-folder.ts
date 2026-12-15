/**
 * The project folder a request is about (Settings, /api/auth, /api/models):
 * the current project, never one picked by hand.
 *
 *   ?session=<id>  → that session's folder (its cwd); unknown id → 404
 *   no session     → the start screen's folder (getCurrentWorkspace)
 */

import { defaultEngine } from "@/agent/engine";
import { getCurrentWorkspace } from "@/agent/app-prefs";
import { jsonError } from "./route-helpers";
import type { NextResponse } from "next/server";

export function requestFolder(request: Request): string | NextResponse {
  const sessionId = new URL(request.url).searchParams.get("session");
  if (sessionId) {
    const session = defaultEngine.resolveSession(sessionId);
    if (!session) return jsonError(`Unknown session: ${sessionId}`, 404);
    return session.workspacePath;
  }
  return getCurrentWorkspace();
}
