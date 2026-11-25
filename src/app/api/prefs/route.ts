import { NextResponse } from "next/server";
import { validateLoopbackRequest } from "@/transport/loopback-auth";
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
  const check = validateLoopbackRequest(request);
  if (!check.authenticated) {
    return NextResponse.json({ error: check.reason }, { status: 403 });
  }

  try {
    return NextResponse.json({
      ...startModelPrefs(),
      lastWorkspacePath: getCurrentWorkspace(),
      sidebar: getSidebarPrefs(),
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 500 }
    );
  }
}

/** PATCH { sidebar: { open?, width?, skipLeaveConfirm? } } → the stored sidebar prefs. */
export async function PATCH(request: Request) {
  const check = validateLoopbackRequest(request);
  if (!check.authenticated) {
    return NextResponse.json({ error: check.reason }, { status: 403 });
  }
  let patch;
  try {
    const body = (await request.json()) as { sidebar?: unknown };
    patch = parseSidebarPatch(body.sidebar);
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 400 });
  }
  try {
    return NextResponse.json({ sidebar: setSidebarPrefs(patch) });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 500 }
    );
  }
}
