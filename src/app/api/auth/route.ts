import { NextResponse } from "next/server";
import { defaultEngine } from "@/agent/engine";
import { requireLoopback } from "@/transport/loopback-auth";
import { errorResponse } from "@/transport/route-helpers";

export const dynamic = "force-dynamic";

/**
 * GET /api/auth — whether web-agent may run with the machine's credentials
 * (src/agent/auth.ts): `{ allowed, auth, email?, title?, hint? }`. An API
 * key, a gateway token or a cloud provider is allowed; a Claude
 * subscription is refused. A failed check is a 500 with its error (never
 * reported as allowed).
 * The verdict is cached for the server run (the probe takes ~740 ms);
 * `?fresh=1` re-probes (Recheck after setting a key).
 */
export async function GET(request: Request) {
  const denied = requireLoopback(request);
  if (denied) return denied;
  try {
    const refresh = new URL(request.url).searchParams.get("fresh") === "1";
    return NextResponse.json(await defaultEngine.runner.cachedAuthStatus({ refresh }));
  } catch (err) {
    return errorResponse(err);
  }
}
