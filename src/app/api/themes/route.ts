import { NextResponse } from "next/server";
import { defaultEngine } from "@/agent/engine";
import { defaultSessionManager } from "@/agent/session-store";
import { defaultThemeRoots } from "@/agent/themes";
import {
  pickSessionTheme,
  sessionThemeState,
  summarizeThemes,
} from "@/agent/theme-service";
import { requireLoopback } from "@/transport/loopback-auth";
import { errorResponse, jsonError, readJsonObject } from "@/transport/route-helpers";
import { NotFoundError } from "@/shared/errors";

export const dynamic = "force-dynamic";

/**
 * GET /api/themes?sessionId=… → every theme visible from the session's
 * workspace (built-in, ~/.claude/web-agent/themes, <project>/.claude/web-agent/themes;
 * broken ones with their error), the session's theme (+ whether it is
 * locked). The session theme colours the slides AND the app chrome.
 *
 * POST { action: "set_session_theme", sessionId, themeId }   before the first message only
 */
export async function GET(request: Request) {
  const denied = requireLoopback(request);
  if (denied) return denied;

  try {
    const sessionId = new URL(request.url).searchParams.get("sessionId");
    const session = sessionId ? defaultEngine.resolveSession(sessionId) : undefined;
    if (sessionId && !session) throw new NotFoundError(`Unknown session ${sessionId}`);
    return NextResponse.json({
      themes: summarizeThemes(defaultThemeRoots(session?.workspacePath)),
      session: session ? sessionThemeState(session) : null,
    });
  } catch (err) {
    return errorResponse(err);
  }
}

export async function POST(request: Request) {
  const denied = requireLoopback(request);
  if (denied) return denied;

  const body = await readJsonObject(request);
  if (body instanceof Response) return body;

  try {
    switch (body.action) {
      case "set_session_theme": {
        if (typeof body.sessionId !== "string" || typeof body.themeId !== "string") {
          return jsonError("Missing sessionId or themeId", 400);
        }
        const session = defaultEngine.resolveSession(body.sessionId);
        if (!session) throw new NotFoundError(`Unknown session ${body.sessionId}`);
        const updated = pickSessionTheme(defaultSessionManager, session.sessionId, body.themeId);
        return NextResponse.json({ session: sessionThemeState(updated) });
      }
      default:
        return jsonError(`Unknown action: ${String(body.action)}`, 400);
    }
  } catch (err) {
    // A theme that cannot be picked (locked session, broken theme) → 409.
    return errorResponse(err, 409);
  }
}
