import { NextResponse } from "next/server";
import { defaultEngine } from "@/agent/engine";
import { requireLoopback } from "@/transport/loopback-auth";
import { errorResponse } from "@/transport/route-helpers";
import { requestFolder } from "@/transport/request-folder";

export const dynamic = "force-dynamic";

/**
 * GET /api/auth — whether web-agent may run with the machine's credentials
 * (src/agent/auth.ts): `{ allowed, auth, email?, title?, hint? }`. An API
 * key, a gateway token or a cloud provider is allowed; a Claude
 * subscription is refused. A failed check is a 500 with its error (never
 * reported as allowed).
 * The verdict is cached for the server run (the probe takes ~740 ms);
 * `?fresh=1` re-probes (Recheck after setting a key).
 * Per folder (a project's settings.json env may hold its own key):
 * `?session=<id>` checks that session's folder, else the start screen's
 * folder (request-folder.ts).
 */
export async function GET(request: Request) {
  const denied = requireLoopback(request);
  if (denied) return denied;
  const folder = requestFolder(request);
  if (typeof folder !== "string") return folder;
  try {
    const refresh = new URL(request.url).searchParams.get("fresh") === "1";
    return NextResponse.json(await defaultEngine.runner.cachedAuthStatus({ refresh, folder }));
  } catch (err) {
    return errorResponse(err);
  }
}
