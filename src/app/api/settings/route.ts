import fs from "fs";
import { NextResponse } from "next/server";
import { SETTINGS_LEVELS, isSettingsLevel, settingsLevelPath, type SettingsLevel } from "@/agent/settings-levels";
import { requestFolder } from "@/transport/request-folder";
import { defaultEngine } from "@/agent/engine";
import {
  getActivityPanelPrefs,
  getCurrentWorkspace,
  getCustomModels,
  getSessionThemePref,
  parseCustomModelsPatch,
  setActivityPanelPrefs,
  setCustomModels,
  setSessionThemePref,
} from "@/agent/app-prefs";
import {
  isPermissionMode,
  parseModelPick,
  readDefaultMode,
  readModelPrefs,
  writeDefaultMode,
  writeModelPrefs,
  type ModelPrefs,
  type PermissionMode,
} from "@/agent/claude-settings";
import {
  levelConnection,
  parseConnectionPatch,
  readSettingsEnvs,
  resolveConnection,
  writeConnectionEnv,
  type ConnectionPatch,
} from "@/agent/connection";
import { summarizeThemes } from "@/agent/theme-service";
import { defaultThemeRoots, resolveTheme } from "@/agent/themes";
import { requireLoopback } from "@/transport/loopback-auth";
import { errorMessage, errorResponse, jsonError, readJsonObject } from "@/transport/route-helpers";
import { PROJECT_SHARED_WARNING } from "@/lib/connection-labels";

export const dynamic = "force-dynamic";

/** What one level's file holds, as the page shows it (secrets masked). */
function levelState(level: SettingsLevel, folder: string) {
  const file = settingsLevelPath(level, folder);
  let model: ModelPrefs = {};
  let defaultMode: PermissionMode | undefined;
  let error: string | undefined;
  try {
    model = readModelPrefs(file);
    defaultMode = readDefaultMode(file);
  } catch (err) {
    // An unparseable settings.json: shown on the page, never overwritten.
    error = errorMessage(err);
  }
  return {
    path: file,
    exists: fs.existsSync(file),
    model,
    ...(defaultMode ? { defaultMode } : {}),
    connection: levelConnection(file),
    ...(level === "project" ? { warning: PROJECT_SHARED_WARNING } : {}),
    ...(error ? { error } : {}),
  };
}

/**
 * Everything the Settings page shows for the current project `folder`:
 * each level's values (model, permission mode, masked connection), which
 * connection value wins there, and the app-wide prefs. Secrets are masked;
 * never sent in full.
 */
function settingsState(folder: string, fromSession: boolean) {
  const envModel = process.env.ANTHROPIC_MODEL?.trim();
  return {
    project: { folder, fromSession },
    levels: Object.fromEntries(SETTINGS_LEVELS.map((level) => [level, levelState(level, folder)])),
    connection: resolveConnection(process.env, readSettingsEnvs(folder)),
    ...(envModel ? { envModel } : {}),
    customModels: getCustomModels(),
    sessionTheme: getSessionThemePref() ?? null,
    themes: summarizeThemes(defaultThemeRoots(getCurrentWorkspace())).filter((t) => !t.error),
    autoOpen: getActivityPanelPrefs().autoOpen,
  };
}

function fromSession(request: Request): boolean {
  return !!new URL(request.url).searchParams.get("session");
}

/**
 * GET /api/settings[?session=<id>] → the Settings page's state for the
 * current project: that session's folder, else the start screen's.
 */
export async function GET(request: Request) {
  const denied = requireLoopback(request);
  if (denied) return denied;
  const folder = requestFolder(request);
  if (typeof folder !== "string") return folder;
  try {
    return NextResponse.json(settingsState(folder, fromSession(request)));
  } catch (err) {
    return errorResponse(err);
  }
}

/**
 * PATCH ?level=user|project|local[&session=<id>] (level default: user)
 *   { connection?: { ANTHROPIC_API_KEY?|ANTHROPIC_AUTH_TOKEN?|ANTHROPIC_BASE_URL?: string | null },
 *                                            → that level's settings.json "env"
 *     model?: { model?, effort? },           → that level's model / effortLevel
 *     defaultMode?: mode | null,             → that level's permissions.defaultMode
 *     customModels?: { add?: id, remove?: id },  (app-wide, prefs.json)
 *     sessionTheme?: themeId,                    (app-wide: new sessions' theme)
 *     autoOpen?: boolean }                       (app-wide: Activity Auto open)
 * Every part is validated before anything is written (400). A connection
 * change drops the cached auth verdicts + model lists (every folder).
 * Answers the new state (as GET).
 */
export async function PATCH(request: Request) {
  const denied = requireLoopback(request);
  if (denied) return denied;
  const rawLevel = new URL(request.url).searchParams.get("level") ?? "user";
  if (!isSettingsLevel(rawLevel)) return jsonError(`Unknown settings level: ${rawLevel} (user, project or local)`, 400);
  const level: SettingsLevel = rawLevel;
  const folder = requestFolder(request);
  if (typeof folder !== "string") return folder;
  const file = settingsLevelPath(level, folder);

  const body = await readJsonObject(request);
  if (body instanceof Response) return body;

  const known = ["connection", "customModels", "model", "defaultMode", "sessionTheme", "autoOpen"];
  let connection: ConnectionPatch | undefined;
  let customModels: ReturnType<typeof parseCustomModelsPatch> | undefined;
  let model: ModelPrefs | undefined;
  let defaultMode: PermissionMode | null | undefined;
  let sessionTheme: string | undefined;
  let autoOpen: boolean | undefined;
  try {
    const unknown = Object.keys(body).filter((k) => !known.includes(k));
    if (unknown.length) throw new Error(`Unknown setting: ${unknown.join(", ")}`);
    if (Object.keys(body).length === 0) throw new Error(`Nothing to save: send ${known.join(", ")}`);
    if (body.connection !== undefined) connection = parseConnectionPatch(body.connection);
    if (body.customModels !== undefined) customModels = parseCustomModelsPatch(body.customModels);
    if (body.model !== undefined) {
      if (!body.model || typeof body.model !== "object") throw new Error("model must be an object");
      model = parseModelPick(body.model as { model?: unknown; effort?: unknown });
    }
    if (body.defaultMode !== undefined) {
      if (body.defaultMode !== null && !isPermissionMode(body.defaultMode)) {
        throw new Error(`Unknown permission mode: ${String(body.defaultMode)}`);
      }
      defaultMode = body.defaultMode;
    }
    if (body.sessionTheme !== undefined) {
      if (typeof body.sessionTheme !== "string") throw new Error("sessionTheme must be a theme id");
      resolveTheme(body.sessionTheme, defaultThemeRoots(getCurrentWorkspace())); // unknown / broken → throws
      sessionTheme = body.sessionTheme;
    }
    if (body.autoOpen !== undefined) {
      if (typeof body.autoOpen !== "boolean") throw new Error("autoOpen must be a boolean");
      autoOpen = body.autoOpen;
    }
  } catch (err) {
    return errorResponse(err, 400);
  }

  try {
    if (connection) {
      writeConnectionEnv(connection, file);
      defaultEngine.runner.connectionChanged();
    }
    if (model) writeModelPrefs(model, file);
    if (defaultMode !== undefined) writeDefaultMode(defaultMode ?? undefined, file);
    if (customModels) setCustomModels(customModels);
    if (sessionTheme) setSessionThemePref(sessionTheme);
    if (autoOpen !== undefined) setActivityPanelPrefs({ autoOpen });
    return NextResponse.json(settingsState(folder, fromSession(request)));
  } catch (err) {
    return errorResponse(err);
  }
}
