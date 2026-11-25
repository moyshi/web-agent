import { NextResponse } from "next/server";
import { defaultEngine } from "@/agent/engine";
import { validateLoopbackRequest } from "@/transport/loopback-auth";

export const dynamic = "force-dynamic";

/**
 * The model list Claude Code's `/model` shows — the SDK's own
 * `supportedModels()` (value, displayName, description,
 * supportedEffortLevels …). No hardcoded catalog, no fallback list: an SDK
 * failure is reported as an error.
 */
export async function GET(request: Request) {
  const check = validateLoopbackRequest(request);
  if (!check.authenticated) {
    return NextResponse.json({ error: check.reason }, { status: 403 });
  }

  try {
    const models = await defaultEngine.runner.supportedModels();
    return NextResponse.json({ models });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 502 }
    );
  }
}
