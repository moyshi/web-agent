import { NextResponse } from "next/server";
import { defaultEngine } from "@/agent/engine";
import { requireLoopback } from "@/transport/loopback-auth";
import { errorResponse } from "@/transport/route-helpers";

export const dynamic = "force-dynamic";

/**
 * Session history sidebar: every web-agent session in Claude Code's own
 * session list (SDK listSessions, all folders), newest first. Errors are
 * reported (500), never turned into an empty list.
 */
export async function GET(request: Request) {
  const denied = requireLoopback(request);
  if (denied) return denied;
  try {
    return NextResponse.json({ sessions: await defaultEngine.listSidebarSessions() });
  } catch (err) {
    return errorResponse(err);
  }
}
