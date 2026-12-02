import fs from "fs";
import { NextResponse } from "next/server";
import { defaultEngine } from "@/agent/engine";
import { resolveCanvasFile } from "@/agent/canvas-files";
import { requireLoopback } from "@/transport/loopback-auth";
import { errorResponse } from "@/transport/route-helpers";

export const dynamic = "force-dynamic";

/**
 * GET /api/canvas/files/<sessionId>/<agentDir>/<file...>
 *
 * Same-origin file route for the live canvas (part ④): the iframe srcdoc
 * carries `<base href="/api/canvas/files/<sessionId>/<agentDir>/">` so
 * agent-authored html resolves RELATIVE sibling references
 * (styles.css / app.js / data.json) against this route — no absolute
 * URLs, no CDNs.
 *
 * Session→workspace resolution: the FIRST path segment is the session's
 * stable id (minted as a UUID, never adopted), looked up in the
 * SessionStore — memory first, then the
 * `.claude/web-agent/sessions/<id>.json` sidecar. The workspace path
 * NEVER comes from client input. Unknown session → 404 before any disk
 * access.
 *
 * Traversal guard (resolveCanvasFile): every segment is decoded and
 * rejected when empty/./..//absolute/drive-colon; the resolved path must
 * stay inside `<workspace>/.claude/web-agent/canvas/<sessionDir>/<agentDir>/`
 * (the canonical session's own canvas namespace).
 * Violations → 404.
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ path: string[] }> }
) {
  const denied = requireLoopback(request);
  if (denied) return denied;

  const { path: segments } = await params;
  if (!Array.isArray(segments) || segments.length < 2) {
    return NextResponse.json(
      { error: "Expected /api/canvas/files/<sessionId>/<agentDir>/<file...>" },
      { status: 404 }
    );
  }

  const [rawSessionId, agentDir, ...rest] = segments;

  let sessionId: string;
  try {
    sessionId = decodeURIComponent(rawSessionId);
  } catch {
    return NextResponse.json({ error: "Malformed session id" }, { status: 404 });
  }

  const session = defaultEngine.resolveSession(sessionId);
  if (!session) {
    return NextResponse.json(
      { error: `Unknown session ${sessionId}` },
      { status: 404 }
    );
  }

  const resolved = resolveCanvasFile(session.workspacePath, session.sessionId, agentDir, rest);
  if (!resolved.ok) {
    return NextResponse.json({ error: resolved.error }, { status: 404 });
  }

  try {
    const stat = await fs.promises.stat(resolved.absPath);
    if (!stat.isFile()) {
      return NextResponse.json({ error: "Canvas path is not a file" }, { status: 404 });
    }
    const data = await fs.promises.readFile(resolved.absPath);
    return new Response(new Uint8Array(data), {
      headers: {
        "Content-Type": resolved.contentType,
        "Cache-Control": "no-store",
      },
    });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return NextResponse.json({ error: "Canvas file not found" }, { status: 404 });
    }
    // Unreadable (e.g. EACCES): an error, not a missing file.
    return errorResponse(err);
  }
}