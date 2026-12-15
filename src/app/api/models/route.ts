import { NextResponse } from "next/server";
import { defaultEngine } from "@/agent/engine";
import { getCustomModels } from "@/agent/app-prefs";
import { withCustomModels } from "@/lib/models";
import { requireLoopback } from "@/transport/loopback-auth";
import { errorResponse } from "@/transport/route-helpers";
import { requestFolder } from "@/transport/request-folder";

export const dynamic = "force-dynamic";

/**
 * The model list Claude Code's `/model` shows — the SDK's own
 * `supportedModels()` (value, displayName, description,
 * supportedEffortLevels …) — plus the model ids the user added in Settings
 * that the SDK list lacks (appended). No hardcoded catalog, no fallback
 * list: an SDK failure is reported as an error.
 * Per folder like /api/auth (`?session=<id>`, else the start screen's folder).
 */
export async function GET(request: Request) {
  const denied = requireLoopback(request);
  if (denied) return denied;
  const folder = requestFolder(request);
  if (typeof folder !== "string") return folder;
  try {
    const models = await defaultEngine.runner.supportedModels(folder);
    return NextResponse.json({ models: withCustomModels(models, getCustomModels()) });
  } catch (err) {
    return errorResponse(err, 502);
  }
}
