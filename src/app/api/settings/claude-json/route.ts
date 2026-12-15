import { NextResponse } from "next/server";
import { defaultEngine } from "@/agent/engine";
import { SettingsChangedError, readSettingsText, writeSettingsText } from "@/agent/claude-settings";
import { isSettingsLevel, settingsLevelPath, type SettingsLevel } from "@/agent/settings-levels";
import { requireLoopback } from "@/transport/loopback-auth";
import { requestFolder } from "@/transport/request-folder";
import { errorMessage, errorResponse, jsonError, readJsonObject } from "@/transport/route-helpers";

export const dynamic = "force-dynamic";

/**
 * The file one level's editor works on: `?level=user|project|local`
 * (default user) and, for project / local, the current project
 * (`?session=<id>`'s folder, else the start screen's: request-folder.ts).
 * Bad level → 400, unknown session → 404.
 */
function levelFile(request: Request): { level: SettingsLevel; folder: string; file: string } | NextResponse {
  const raw = new URL(request.url).searchParams.get("level") ?? "user";
  if (!isSettingsLevel(raw)) return jsonError(`Unknown settings level: ${raw} (user, project or local)`, 400);
  const folder = requestFolder(request);
  if (typeof folder !== "string") return folder;
  return { level: raw, folder, file: settingsLevelPath(raw, folder) };
}

/**
 * The Settings page's raw settings.json editor, per level (Claude Code's
 * scopes): user ~/.claude/settings.json ($CLAUDE_CONFIG_DIR when set),
 * project <folder>/.claude/settings.json, local <folder>/.claude/settings.local.json.
 * GET → { level, folder, path, text, exists, mtimeMs?, parseError? }
 */
export async function GET(request: Request) {
  const denied = requireLoopback(request);
  if (denied) return denied;
  const target = levelFile(request);
  if (target instanceof NextResponse) return target;
  try {
    return NextResponse.json({ level: target.level, folder: target.folder, ...readSettingsText(target.file) });
  } catch (err) {
    return errorResponse(err);
  }
}

/**
 * PUT ?level=…[&session=…] { text, mtimeMs? } → saves the text when it is a
 * JSON object (400 with the parse error otherwise, nothing written).
 * `mtimeMs` = what GET answered (absent when the file did not exist): the
 * file changed since → 409. A missing file (and its .claude folder) is
 * created on this first save only. Its `env` block may change the
 * connection → cached auth verdicts and model lists are dropped.
 */
export async function PUT(request: Request) {
  const denied = requireLoopback(request);
  if (denied) return denied;
  const target = levelFile(request);
  if (target instanceof NextResponse) return target;

  const body = await readJsonObject(request);
  if (body instanceof Response) return body;
  if (typeof body.text !== "string") return jsonError("text must be a string", 400);
  if (body.mtimeMs !== undefined && typeof body.mtimeMs !== "number") return jsonError("mtimeMs must be a number", 400);
  try {
    const saved = writeSettingsText(body.text, body.mtimeMs as number | undefined, target.file);
    defaultEngine.runner.connectionChanged();
    return NextResponse.json({ level: target.level, folder: target.folder, ...saved });
  } catch (err) {
    if (err instanceof SettingsChangedError) return jsonError(err.message, 409);
    if (/^Not valid JSON|must be a JSON object/.test(errorMessage(err))) return jsonError(errorMessage(err), 400);
    return errorResponse(err);
  }
}
