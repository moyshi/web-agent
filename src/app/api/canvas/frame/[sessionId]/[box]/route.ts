import { defaultEngine } from "@/agent/engine";
import { isValidBoxName } from "@/agent/box-names";
import { requireLoopback } from "@/transport/loopback-auth";

export const dynamic = "force-dynamic";

/**
 * GET /api/canvas/frame/<sessionId>/<box>
 *
 * Portal boxes: the FULL iframe document for one sub-agent
 * box — the box's last good canvas (canvas/<box>/main.html|tsx), wrapped
 * by buildIframeDocument with `<base href>` → the box's file dir and
 * `window.__canvasBox` set. The main canvas runtime mounts it as the
 * `src` of a nested iframe inside `[data-canvas-box="<box>"]`.
 * Unknown session / invalid box / no entry yet → 404.
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ sessionId: string; box: string }> }
) {
  const denied = requireLoopback(request);
  if (denied) return denied;

  const { sessionId: rawSessionId, box: rawBox } = await params;
  let sessionId: string;
  let box: string;
  try {
    sessionId = decodeURIComponent(rawSessionId);
    box = decodeURIComponent(rawBox);
  } catch {
    return new Response("Malformed path", { status: 404 });
  }
  if (!isValidBoxName(box)) {
    return new Response("Invalid box name", { status: 404 });
  }

  // Root-relative URLs (serverOrigin ""): the box's <base> and files then
  // resolve against this document's own origin — the page's. An absolute
  // origin from request.url can differ from the page's (Next builds it from
  // its configured hostname, e.g. localhost while the page is on 127.0.0.1,
  // or http://127.0.0.1:<port> behind portless's http://web-agent.localhost),
  // which made the box's file loads cross-origin.
  const doc = defaultEngine.buildBoxDocument(sessionId, box, "");
  if (!doc) {
    return new Response("Box canvas not found", { status: 404 });
  }
  return new Response(doc, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}
