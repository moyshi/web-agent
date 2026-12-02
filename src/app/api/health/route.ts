import { NextResponse } from "next/server";
import { requireLoopback } from "@/transport/loopback-auth";
import { PROTOCOL_VERSION } from "@/protocol";

export const dynamic = "force-dynamic";

/** Liveness (the CLI waits for it): protocol version + engine. */
export async function GET(request: Request) {
  const denied = requireLoopback(request);
  if (denied) return denied;

  return NextResponse.json({
    status: "ok",
    protocolVersion: PROTOCOL_VERSION,
    engine: "claude-agent-sdk",
    permissionsFile: "~/.claude/web-agent/permissions.json",
  });
}
