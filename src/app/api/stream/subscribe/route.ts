import { NextResponse } from "next/server";
import { requireLoopback } from "@/transport/loopback-auth";
import { jsonError, nonEmptyString, readJsonObject } from "@/transport/route-helpers";
import { defaultStreamHub } from "@/transport/stream-hub";
import { subscribeTopic } from "@/transport/stream-topics";

export const dynamic = "force-dynamic";

/**
 * POST /api/stream/subscribe {client, topic, pageId, on, takeOver?, lastEventId?}
 *
 * A tab joins (`on: true`) or leaves a topic on its browser's shared stream
 * (GET /api/stream). The topic's first events (bootstrap / snapshot, or
 * page.elsewhere) go out on the stream right away. Answers {ok} or {error}
 * (404 unknown client or session, 400 bad request).
 */
export async function POST(request: Request) {
  const denied = requireLoopback(request);
  if (denied) return denied;

  const body = await readJsonObject(request);
  if (body instanceof Response) return body;
  const client = nonEmptyString(body.client);
  const topic = nonEmptyString(body.topic);
  const pageId = nonEmptyString(body.pageId);
  if (!client || !topic || !pageId) return jsonError("Missing client, topic or pageId", 400);
  if (typeof body.on !== "boolean") return jsonError("Missing on", 400);

  const result = await subscribeTopic(defaultStreamHub, {
    client,
    topic,
    pageId,
    on: body.on,
    takeOver: body.takeOver === true,
    lastEventId: nonEmptyString(body.lastEventId),
  });
  return result.ok ? NextResponse.json({ ok: true }) : jsonError(result.error, result.status);
}
