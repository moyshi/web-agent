import { NextResponse } from "next/server";
import { defaultEngine } from "@/agent/engine";
import { validateLoopbackRequest } from "@/transport/loopback-auth";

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
  const check = validateLoopbackRequest(request);
  if (!check.authenticated) {
    return NextResponse.json({ error: check.reason }, { status: 403 });
  }
  try {
    const refresh = new URL(request.url).searchParams.get("fresh") === "1";
    const status = await defaultEngine.runner.cachedAuthStatus({ refresh });
    return NextResponse.json(status);
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 500 }
    );
  }
}
