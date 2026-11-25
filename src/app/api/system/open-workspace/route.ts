import { exec } from "child_process";
import { existsSync, realpathSync } from "fs";
import { NextResponse } from "next/server";
import { defaultEngine } from "@/agent/engine";
import { defaultSessionManager } from "@/agent/session-store";
import { validateLoopbackRequest } from "@/transport/loopback-auth";
import { launchDir } from "@/agent/app-paths";

export const dynamic = "force-dynamic";

/**
 * POST /api/system/open-workspace — open the session's active workspace
 * folder in the OS file explorer. The path is resolved exclusively from the
 * server-side session registry (never from client input), so it can only ever
 * open a folder the server itself created the session in.
 */
export async function POST(request: Request) {
  const check = validateLoopbackRequest(request);
  if (!check.authenticated) {
    return NextResponse.json({ error: check.reason }, { status: 403 });
  }

  try {
    const body = (await request.json().catch(() => ({}))) as { sessionId?: string };
    const rawSessionId = typeof body.sessionId === "string" ? body.sessionId : "";

    const canonical = rawSessionId ? defaultEngine.canonical(rawSessionId) : rawSessionId;
    const session =
      (canonical && defaultSessionManager.getSession(canonical)) ||
      (rawSessionId ? defaultSessionManager.getSession(rawSessionId) : undefined);

    const workspacePath = session?.workspacePath || launchDir();

    if (!existsSync(workspacePath)) {
      return NextResponse.json(
        { error: `Workspace path does not exist: ${workspacePath}` },
        { status: 404 }
      );
    }

    const resolvedPath = realpathSync(workspacePath);

    const platform = process.platform;
    const command =
      platform === "win32"
        ? `explorer.exe "${resolvedPath}"`
        : platform === "darwin"
        ? `open "${resolvedPath}"`
        : `xdg-open "${resolvedPath}"`;

    exec(command, { timeout: 5000 }, (err) => {
      if (err) {
        console.error(`[open-workspace] failed to open ${resolvedPath}:`, err.message);
      }
    });

    return NextResponse.json({ ok: true, workspacePath: resolvedPath });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 500 }
    );
  }
}