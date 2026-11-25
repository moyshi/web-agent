import { NextResponse } from "next/server";
import { defaultEngine } from "@/agent/engine";
import { NotFoundError } from "@/shared/errors";
import { validateLoopbackRequest } from "@/transport/loopback-auth";

export const dynamic = "force-dynamic";

/** Rename = Claude Code's own title (SDK renameSession, same as /rename). Body: { title }. */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ sessionId: string }> }
) {
  const check = validateLoopbackRequest(request);
  if (!check.authenticated) {
    return NextResponse.json({ error: check.reason }, { status: 403 });
  }
  const { sessionId } = await params;
  const body = (await request.json().catch(() => ({}))) as { title?: unknown };
  const title = typeof body.title === "string" ? body.title.trim() : "";
  if (!title) return NextResponse.json({ error: "Title is empty" }, { status: 400 });
  try {
    await defaultEngine.renameSession(sessionId, title);
    return NextResponse.json({ ok: true });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: err instanceof NotFoundError ? 404 : 500 }
    );
  }
}
