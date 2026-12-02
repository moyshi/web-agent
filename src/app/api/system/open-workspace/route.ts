import { execFile } from "child_process";
import { existsSync, realpathSync } from "fs";
import { NextResponse } from "next/server";
import { defaultEngine } from "@/agent/engine";
import { requireLoopback } from "@/transport/loopback-auth";
import { errorResponse, jsonError, nonEmptyString, readJsonObject } from "@/transport/route-helpers";

export const dynamic = "force-dynamic";

/** The OS file explorer; the folder is its argument, never shell text. */
const OPEN_FOLDER = process.platform === "win32" ? "explorer.exe" : process.platform === "darwin" ? "open" : "xdg-open";

/**
 * POST /api/system/open-workspace { sessionId } — open the session's
 * workspace folder in the OS file explorer. The path is resolved
 * exclusively from the server-side session registry (never from client
 * input). Unknown session → 404.
 */
export async function POST(request: Request) {
  const denied = requireLoopback(request);
  if (denied) return denied;

  const body = await readJsonObject(request);
  if (body instanceof Response) return body;
  const sessionId = nonEmptyString(body.sessionId);
  if (!sessionId) return jsonError("Missing sessionId", 400);
  const session = defaultEngine.resolveSession(sessionId);
  if (!session) return jsonError(`Unknown session ${sessionId}`, 404);

  try {
    if (!existsSync(session.workspacePath)) {
      return jsonError(`Workspace path does not exist: ${session.workspacePath}`, 404);
    }
    const resolvedPath = realpathSync(session.workspacePath);
    execFile(OPEN_FOLDER, [resolvedPath], { timeout: 5000 }, (err) => {
      if (err) console.error(`[open-workspace] failed to open ${resolvedPath}:`, err.message);
    });
    return NextResponse.json({ ok: true, workspacePath: resolvedPath });
  } catch (err) {
    return errorResponse(err);
  }
}
