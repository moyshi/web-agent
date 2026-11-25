import { defaultEngine } from "@/agent/engine";
import { appCssForSession, defaultThemeRoots } from "@/agent/themes";
import { requireLoopback } from "@/transport/loopback-auth";

export const dynamic = "force-dynamic";

/**
 * GET /api/themes/app-css?sessionId=… → the app chrome's CSS while that
 * session is open, read live from its theme's folder (app: same → canvas.css,
 * app: own → app.css, none/Classic → empty). No session → empty (Classic).
 * Unknown session → 404.
 */
export async function GET(request: Request) {
  const denied = requireLoopback(request);
  if (denied) return denied;
  const sessionId = new URL(request.url).searchParams.get("sessionId");
  const css = { "Content-Type": "text/css; charset=utf-8", "Cache-Control": "no-store" };
  if (!sessionId) return new Response("", { headers: css });

  const session = defaultEngine.resolveSession(sessionId);
  if (!session) return new Response(`/* Unknown session ${sessionId.replace(/\*\//g, "")} */`, { status: 404, headers: css });
  try {
    return new Response(appCssForSession(session.theme, defaultThemeRoots(session.workspacePath)), { headers: css });
  } catch (err) {
    return new Response(`/* app theme error: ${String(err instanceof Error ? err.message : err).replace(/\*\//g, "* /")} */`, {
      status: 500,
      headers: css,
    });
  }
}
