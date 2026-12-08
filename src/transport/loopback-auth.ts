/**
 * Transport Layer: loopback-only request gate.
 *
 * Every API route handler starts with requireLoopback(request). Refused (403):
 *  - a Host that is not loopback (DNS rebinding: a site whose name resolves
 *    to 127.0.0.1 still sends its own name as Host). `localhost` and
 *    `*.localhost` count as loopback (portless: http://web-agent.localhost);
 *  - an Origin that is not this server's own origin — another site, or
 *    another local server on a different port (both could otherwise drive
 *    the agent);
 *  - a browser request the browser marks as not same-origin
 *    (Sec-Fetch-Site), which also covers the no-cors GETs (<img>, <script>)
 *    that carry no Origin header.
 * Non-browser clients (the CLI's health probe, curl) send neither header.
 */

import { NextResponse } from "next/server";

export interface AuthValidationResult {
  authenticated: boolean;
  reason?: string;
}

export function isLoopbackAddress(ip: string | null | undefined): boolean {
  if (!ip) return false;
  const cleanIp = ip.replace(/^\[|\]$/g, "");
  return (
    cleanIp === "127.0.0.1" ||
    cleanIp === "::1" ||
    cleanIp === "::ffff:127.0.0.1" ||
    cleanIp === "localhost"
  );
}

/**
 * A Host name that can only point at this machine: a loopback address, or
 * `localhost` / any `*.localhost` name. Browsers resolve `.localhost` to
 * loopback themselves and the name is reserved (RFC 6761), so no public
 * site can own it: DNS rebinding cannot use it. portless serves the app at
 * http://web-agent.localhost (and <branch>.web-agent.localhost).
 */
export function isLoopbackHostname(hostname: string | null | undefined): boolean {
  if (!hostname) return false;
  const name = hostname.toLowerCase().replace(/\.$/, "");
  if (name === "localhost") return true;
  if (name.endsWith(".localhost")) {
    // Plain DNS labels only.
    return name
      .slice(0, -".localhost".length)
      .split(".")
      .every((label) => /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(label));
  }
  return isLoopbackAddress(name);
}

/** Sec-Fetch-Site values a browser sends for this app's own requests ("none" = typed in the address bar). */
const OWN_FETCH_SITES = new Set(["same-origin", "none"]);

export function validateLoopbackRequest(request: Request): AuthValidationResult {
  const host = request.headers.get("host") || "";
  let hostUrl: URL | undefined;
  try {
    hostUrl = new URL(`http://${host}`);
  } catch {
    hostUrl = undefined;
  }
  if (!hostUrl || !isLoopbackHostname(hostUrl.hostname)) {
    return {
      authenticated: false,
      reason: `Disallowed host: "${host}". Must be 127.0.0.1, ::1, localhost or a *.localhost name.`,
    };
  }

  const origin = request.headers.get("origin");
  if (origin) {
    let originHost: string | undefined;
    try {
      originHost = new URL(origin).host;
    } catch {
      return { authenticated: false, reason: `Invalid Origin header: "${origin}"` };
    }
    if (originHost !== hostUrl.host) {
      return {
        authenticated: false,
        reason: `Disallowed origin: "${origin}". Only this app's own pages (${hostUrl.host}) may call it.`,
      };
    }
  }

  const fetchSite = request.headers.get("sec-fetch-site");
  if (fetchSite && !OWN_FETCH_SITES.has(fetchSite)) {
    return { authenticated: false, reason: `Disallowed cross-origin request (Sec-Fetch-Site: ${fetchSite}).` };
  }

  return { authenticated: true };
}

/**
 * Route-handler gate: returns a 403 Response when the request is refused
 * (see the header comment), or null when it may proceed. The FIRST line of
 * every handler:
 *
 *   const denied = requireLoopback(request);
 *   if (denied) return denied;
 */
export function requireLoopback(request: Request): Response | null {
  const result = validateLoopbackRequest(request);
  if (!result.authenticated) {
    return NextResponse.json({ error: result.reason }, { status: 403 });
  }
  return null;
}
