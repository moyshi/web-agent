import { NextResponse } from "next/server";
import { defaultEngine } from "@/agent/engine";
import { defaultSessionManager } from "@/agent/session-store";
import { defaultThemeRoots } from "@/agent/themes";
import {
  pickSessionTheme,
  sessionThemeState,
  summarizeThemes,
} from "@/agent/theme-service";
import { validateLoopbackRequest } from "@/transport/loopback-auth";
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
  const check = validateLoopbackRequest(request);
  if (!check.authenticated) return NextResponse.json({ error: check.reason }, { status: 403 });

  try {
    const sessionId = new URL(request.url).searchParams.get("sessionId");
    const session = sessionId ? defaultEngine.resolveSession(sessionId) : undefined;
    if (sessionId && !session) throw new NotFoundError(`Unknown session ${sessionId}`);
    return NextResponse.json({
      themes: summarizeThemes(defaultThemeRoots(session?.workspacePath)),
      session: session ? sessionThemeState(session) : null,
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: err instanceof NotFoundError ? 404 : 500 }
    );
  }
}

export async function POST(request: Request) {
  const check = validateLoopbackRequest(request);
  if (!check.authenticated) return NextResponse.json({ error: check.reason }, { status: 403 });

  let body: { action?: unknown; sessionId?: unknown; themeId?: unknown };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Body must be JSON" }, { status: 400 });
  }

  try {
    switch (body.action) {
      case "set_session_theme": {
        if (typeof body.sessionId !== "string" || typeof body.themeId !== "string") {
          return NextResponse.json({ error: "Missing sessionId or themeId" }, { status: 400 });
        }
        const session = defaultEngine.resolveSession(body.sessionId);
        if (!session) throw new NotFoundError(`Unknown session ${body.sessionId}`);
        const updated = pickSessionTheme(defaultSessionManager, session.sessionId, body.themeId);
        return NextResponse.json({ session: sessionThemeState(updated) });
      }
      default:
        return NextResponse.json({ error: `Unknown action: ${String(body.action)}` }, { status: 400 });
    }
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: err instanceof NotFoundError ? 404 : 409 }
    );
  }
}
