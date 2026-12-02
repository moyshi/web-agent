import { NextResponse } from "next/server";
import { defaultEngine } from "@/agent/engine";
import { requireLoopback } from "@/transport/loopback-auth";
import { errorResponse, jsonError, readJsonObject } from "@/transport/route-helpers";

export const dynamic = "force-dynamic";

/** Rename = Claude Code's own title (SDK renameSession, same as /rename). Body: { title }. */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ sessionId: string }> }
) {
  const denied = requireLoopback(request);
  if (denied) return denied;
  const { sessionId } = await params;
  const body = await readJsonObject(request);
  if (body instanceof Response) return body;
  const title = typeof body.title === "string" ? body.title.trim() : "";
  if (!title) return jsonError("Title is empty", 400);
  try {
    await defaultEngine.renameSession(sessionId, title);
    return NextResponse.json({ ok: true });
  } catch (err) {
    return errorResponse(err);
  }
}
