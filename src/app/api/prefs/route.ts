import { NextResponse } from "next/server";
import { requireLoopback } from "@/transport/loopback-auth";
import { errorResponse, readJsonObject } from "@/transport/route-helpers";
import { startModelPrefs } from "@/agent/claude-settings";
import { settingsLevelFiles } from "@/agent/settings-levels";
import {
  getActivityPanelPrefs,
  getCurrentWorkspace,
  getSidebarPrefs,
  getTourSeen,
  parseActivityPanelPatch,
  parseSidebarPatch,
  parseTourSeen,
  setActivityPanelPrefs,
  setSidebarPrefs,
  setTourSeen,
  type ActivityPanelPatch,
  type SidebarPrefs,
} from "@/agent/app-prefs";

export const dynamic = "force-dynamic";

/**
 * What the start screen pre-fills: the remembered model + effort (Claude
 * Code's ~/.claude/settings.json) and the current folder (the launch folder,
 * or the last one a session was started in while this process runs); plus
 * the session sidebar's prefs (open, width, don't-ask-again), the
 * Activity panel's (open, autoOpen) and `tourSeen` (first-run tour done)
 * from the app's own prefs file.
 * `?session=<id>` resolves the Activity panel's `open` for that session.
 */
export async function GET(request: Request) {
  const denied = requireLoopback(request);
  if (denied) return denied;

  try {
    const sessionId = new URL(request.url).searchParams.get("session") || undefined;
    return NextResponse.json({
      ...startModelPrefs(process.env, settingsLevelFiles(getCurrentWorkspace())),
      lastWorkspacePath: getCurrentWorkspace(),
      sidebar: getSidebarPrefs(),
      activityPanel: getActivityPanelPrefs(sessionId),
      tourSeen: getTourSeen(),
    });
  } catch (err) {
    return errorResponse(err);
  }
}

/**
 * PATCH { sidebar?: { open?, width?, skipLeaveConfirm? },
 *         activityPanel?: { autoOpen?, open?, sessionId?, width? },
 *         tourSeen?: boolean }
 * → the stored values of each part sent. `activityPanel.open` is a manual
 * open/close in `sessionId` (also becomes the last choice).
 */
export async function PATCH(request: Request) {
  const denied = requireLoopback(request);
  if (denied) return denied;

  const body = await readJsonObject(request);
  if (body instanceof Response) return body;
  let sidebar: Partial<SidebarPrefs> | undefined;
  let activityPanel: ActivityPanelPatch | undefined;
  let tourSeen: boolean | undefined;
  try {
    if (body.sidebar === undefined && body.activityPanel === undefined && body.tourSeen === undefined) {
      throw new Error("Nothing to save: send sidebar, activityPanel and/or tourSeen");
    }
    if (body.sidebar !== undefined) sidebar = parseSidebarPatch(body.sidebar);
    if (body.activityPanel !== undefined) activityPanel = parseActivityPanelPatch(body.activityPanel);
    if (body.tourSeen !== undefined) tourSeen = parseTourSeen(body.tourSeen);
  } catch (err) {
    return errorResponse(err, 400);
  }
  try {
    return NextResponse.json({
      ...(sidebar ? { sidebar: setSidebarPrefs(sidebar) } : {}),
      ...(activityPanel ? { activityPanel: setActivityPanelPrefs(activityPanel) } : {}),
      ...(tourSeen !== undefined ? { tourSeen: setTourSeen(tourSeen) } : {}),
    });
  } catch (err) {
    return errorResponse(err);
  }
}
