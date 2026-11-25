import { defaultEngine } from "@/agent/engine";
import { sessionThemeOrClassic } from "@/agent/themes";
import { requireLoopback } from "@/transport/loopback-auth";

export const dynamic = "force-dynamic";

/**
 * GET /api/canvas/theme/<sessionId>
 *
 * The session theme's canvas.css (its snapshot, so it never changes during
 * the session; Classic for sessions created before themes). Every canvas
 * page of the session links it after the kit stylesheet. Unknown session → 404.
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ sessionId: string }> }
) {
  const denied = requireLoopback(request);
  if (denied) return denied;

  const { sessionId: raw } = await params;
  let sessionId: string;
  try {
    sessionId = decodeURIComponent(raw);
  } catch {
    return new Response("Malformed session id", { status: 404 });
  }
  const session = defaultEngine.resolveSession(sessionId);
  if (!session) return new Response(`Unknown session ${sessionId}`, { status: 404 });

  try {
    const css = sessionThemeOrClassic(session.theme).canvasCss;
    return new Response(css, {
      headers: { "Content-Type": "text/css; charset=utf-8", "Cache-Control": "no-store" },
    });
  } catch (err) {
    return new Response(`/* theme error: ${String(err instanceof Error ? err.message : err).replace(/\*\//g, "* /")} */`, {
      status: 500,
      headers: { "Content-Type": "text/css; charset=utf-8" },
    });
  }
}
