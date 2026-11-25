import { NextResponse } from "next/server";
import { validateLoopbackRequest } from "@/transport/loopback-auth";
import { PROTOCOL_VERSION } from "@/protocol";

export const dynamic = "force-dynamic";

/**
 * Security profiles removed — health now reports engine + gateway.
 */
export async function GET(request: Request) {
  const loopbackCheck = validateLoopbackRequest(request);
  if (!loopbackCheck.authenticated) {
    return NextResponse.json(
      { status: "error", message: loopbackCheck.reason },
      { status: 403 }
    );
  }

  return NextResponse.json({
    status: "ok",
    protocolVersion: PROTOCOL_VERSION,
    engine: "claude-agent-sdk",
    permissionsFile: "~/.claude/web-agent/permissions.json",
  });
}
