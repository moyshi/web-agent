import { NextResponse } from "next/server";
import { requireLoopback } from "@/transport/loopback-auth";
import { errorResponse, readJsonObject } from "@/transport/route-helpers";
import { startModelPrefs } from "@/agent/claude-settings";
import {
  getCurrentWorkspace,
  getSidebarPrefs,
  parseSidebarPatch,
  setSidebarPrefs,
} from "@/agent/app-prefs";

export const dynamic = "force-dynamic";

/**
 * What the start screen pre-fills: the remembered model + effort (Claude
 * Code's ~/.claude/settings.json) and the current folder (the launch folder,
 * or the last one a session was started in while this process runs); plus
 * the session sidebar's prefs (open, width, don't-ask-again) from the app's
 * own prefs file.
 */
export async function GET(request: Request) {
  const denied = requireLoopback(request);
  if (denied) return denied;

  try {
    return NextResponse.json({
      ...startModelPrefs(),
      lastWorkspacePath: getCurrentWorkspace(),
      sidebar: getSidebarPrefs(),
    });
  } catch (err) {
    return errorResponse(err);
  }
}

/** PATCH { sidebar: { open?, width?, skipLeaveConfirm? } } → the stored sidebar prefs. */
export async function PATCH(request: Request) {
  const denied = requireLoopback(request);
  if (denied) return denied;

  const body = await readJsonObject(request);
  if (body instanceof Response) return body;
  let patch;
  try {
    patch = parseSidebarPatch(body.sidebar);
  } catch (err) {
    return errorResponse(err, 400);
  }
  try {
    return NextResponse.json({ sidebar: setSidebarPrefs(patch) });
  } catch (err) {
    return errorResponse(err);
  }
}
