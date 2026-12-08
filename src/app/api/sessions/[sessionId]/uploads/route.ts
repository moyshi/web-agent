import { NextResponse } from "next/server";
import { defaultEngine } from "@/agent/engine";
import { saveUploads, type UploadFile } from "@/agent/uploads";
import { requireLoopback } from "@/transport/loopback-auth";
import { errorResponse, jsonError } from "@/transport/route-helpers";
import { MAX_UPLOAD_REQUEST_BYTES, formatBytes } from "@/shared/attachments";

export const dynamic = "force-dynamic";

/**
 * POST /api/sessions/<sessionId>/uploads — multipart FormData; every File
 * entry (any field name, any type, ≤ 25 MB each) is saved under the
 * session's workspace (`.claude/web-agent/uploads/<sessionId>/`).
 * → `{ files: [{ name, path, size }] }` in the order sent; `path` is
 * absolute — the message to the agent lists it under "Attached:".
 * Errors are `{ error }`: 400 (not multipart / no file), 404 (unknown
 * session), 413 (a file over the limit, or a body over
 * MAX_UPLOAD_REQUEST_BYTES — nothing is saved).
 * Called by the message boxes and from canvas iframes (same origin).
 */
export async function POST(request: Request, { params }: { params: Promise<{ sessionId: string }> }) {
  const denied = requireLoopback(request);
  if (denied) return denied;

  const { sessionId } = await params;
  const session = defaultEngine.resolveSession(sessionId);
  if (!session) return jsonError(`Unknown session ${sessionId}`, 404);

  // Refused before formData() buffers the whole body in memory.
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_UPLOAD_REQUEST_BYTES) {
    return jsonError(
      `The upload is ${formatBytes(declared)}; one send may carry at most ${formatBytes(MAX_UPLOAD_REQUEST_BYTES)}.`,
      413
    );
  }

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return jsonError("Expected a multipart/form-data body with files", 400);
  }
  const files: UploadFile[] = [];
  for (const value of form.values()) {
    if (typeof value !== "string") files.push(value);
  }

  try {
    const saved = await saveUploads(session.workspacePath, session.sessionId, files);
    return NextResponse.json({ files: saved });
  } catch (err) {
    return errorResponse(err);
  }
}
