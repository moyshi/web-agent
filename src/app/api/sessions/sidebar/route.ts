import { NextResponse } from "next/server";
import { defaultEngine } from "@/agent/engine";
import { validateLoopbackRequest } from "@/transport/loopback-auth";

export const dynamic = "force-dynamic";

/**
 * Session history sidebar: every web-agent session in Claude Code's own
 * session list (SDK listSessions, all folders), newest first. Errors are
 * reported (500), never turned into an empty list.
 */
export async function GET(request: Request) {
  const check = validateLoopbackRequest(request);
  if (!check.authenticated) {
    return NextResponse.json({ error: check.reason }, { status: 403 });
  }
  try {
    const sessions = await defaultEngine.listSidebarSessions();
    return NextResponse.json({ sessions });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 500 }
    );
  }
}
