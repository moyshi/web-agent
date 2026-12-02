import { NextResponse } from "next/server";
import { defaultEngine } from "@/agent/engine";
import { requireLoopback } from "@/transport/loopback-auth";
import { errorResponse } from "@/transport/route-helpers";

export const dynamic = "force-dynamic";

/**
 * The model list Claude Code's `/model` shows — the SDK's own
 * `supportedModels()` (value, displayName, description,
 * supportedEffortLevels …). No hardcoded catalog, no fallback list: an SDK
 * failure is reported as an error.
 */
export async function GET(request: Request) {
  const denied = requireLoopback(request);
  if (denied) return denied;
  try {
    return NextResponse.json({ models: await defaultEngine.runner.supportedModels() });
  } catch (err) {
    return errorResponse(err, 502);
  }
}
