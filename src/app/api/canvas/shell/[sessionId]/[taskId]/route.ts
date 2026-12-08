import { NextResponse } from "next/server";
import { defaultEngine } from "@/agent/engine";
import { isValidShellTaskId } from "@/agent/shell-outputs";
import { readShellChunk } from "@/agent/shell-output-file";
import { requireLoopback } from "@/transport/loopback-auth";
import { errorMessage, jsonError } from "@/transport/route-helpers";

export const dynamic = "force-dynamic";

/**
 * GET /api/canvas/shell/<sessionId>/<taskId>?from=<byte offset>
 *
 * Terminal boxes (`<div data-canvas-shell="<task id>">`): the output of one
 * background shell of the session's main agent, from `from` on:
 *   { description, status, exitCode?, data (base64), next, size }
 * The box polls with `from = next` while status is "running" (plain
 * requests, so no long-lived connection counts against the browser's
 * per-origin limit). Unknown shell → 404; output not written yet → empty data.
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ sessionId: string; taskId: string }> }
) {
  const denied = requireLoopback(request);
  if (denied) return denied;

  const { sessionId, taskId } = await params;
  if (!isValidShellTaskId(taskId)) return jsonError("Invalid task id", 404);
  if (!defaultEngine.resolveSession(sessionId)) return jsonError(`Unknown session ${sessionId}`, 404);

  const info = defaultEngine.shellInfo(sessionId, taskId);
  if (!info) return jsonError(`No background shell "${taskId}" in this session`, 404);

  const fromRaw = Number(new URL(request.url).searchParams.get("from") ?? "0");
  const from = Number.isFinite(fromRaw) && fromRaw > 0 ? Math.floor(fromRaw) : 0;

  let chunk = { data: "", next: from, size: 0 };
  if (info.outputFile) {
    try {
      chunk = await readShellChunk(info.outputFile, from);
    } catch (err) {
      // Not created yet while the shell starts; gone after an OS temp clean.
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") return jsonError(errorMessage(err), 500);
    }
  }

  return NextResponse.json(
    {
      description: info.description,
      status: info.status,
      ...(info.exitCode !== undefined ? { exitCode: info.exitCode } : {}),
      ...chunk,
    },
    { headers: { "Cache-Control": "no-store" } }
  );
}
