import { NextResponse } from "next/server";
import { defaultEngine } from "@/agent/engine";
import { requireLoopback } from "@/transport/loopback-auth";
import { rejectNotLivePage } from "@/transport/live-page-guard";
import { jsonError, nonEmptyString, readJsonObject } from "@/transport/route-helpers";
import type { PermissionResolvedPayload } from "@/protocol";

export const dynamic = "force-dynamic";

const DECISIONS: readonly PermissionResolvedPayload["decision"][] = ["allow_once", "allow_always", "deny"];

/**
 * Resolves an inline overlay approval card of `sessionId`. Only
 * the session's live page may answer (409 otherwise); a card that already
 * ended (e.g. interrupted) gets { resolved: false } (stale). Any decision
 * other than the three is a 400 (the broker treats every non-deny as allow).
 */
export async function POST(request: Request) {
  const denied = requireLoopback(request);
  if (denied) return denied;

  const body = await readJsonObject(request);
  if (body instanceof Response) return body;
  const sessionId = nonEmptyString(body.sessionId);
  const requestId = nonEmptyString(body.requestId);
  const decision = body.decision as PermissionResolvedPayload["decision"];
  if (!sessionId || !requestId || !body.decision) {
    return jsonError("Missing sessionId, requestId or decision", 400);
  }
  if (!DECISIONS.includes(decision)) return jsonError(`Unknown decision: ${String(body.decision)}`, 400);
  if (body.reason !== undefined && typeof body.reason !== "string") return jsonError("reason must be a string", 400);

  const notLive = rejectNotLivePage(sessionId, body.pageId);
  if (notLive) return notLive;
  // The card must be one of this session's.
  if (!defaultEngine.broker.listPending(defaultEngine.canonical(sessionId)).some((p) => p.requestId === requestId)) {
    return NextResponse.json({ status: "stale", resolved: false });
  }

  const resolved = defaultEngine.resolveDecision({ requestId, decision, reason: body.reason });
  return NextResponse.json({ status: resolved ? "resolved" : "stale", resolved });
}
