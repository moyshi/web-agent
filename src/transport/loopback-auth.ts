/**
 * Transport Layer: Loopback Authentication & Origin/Host Verification
 *
 * Every API route handler starts with requireLoopback(request) (or the older
 * inline validateLoopbackRequest form, same check): non-loopback Host (or
 * Origin, when present) → immediate 403 JSON response.
 */

import crypto from "crypto";
import { NextResponse } from "next/server";
import { AuthenticationError } from "@/shared/errors";

const globalForAuth = globalThis as unknown as {
  serverLaunchSecret?: string;
};
const SERVER_LAUNCH_SECRET =
  globalForAuth.serverLaunchSecret ?? crypto.randomBytes(32).toString("hex");
if (process.env.NODE_ENV !== "production") {
  globalForAuth.serverLaunchSecret = SERVER_LAUNCH_SECRET;
}

export function getServerLaunchSecret(): string {
  return SERVER_LAUNCH_SECRET;
}

export interface AuthValidationResult {
  authenticated: boolean;
  reason?: string;
}

function constantTimeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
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

export function validateLoopbackRequest(request: Request, requireAuthToken = false): AuthValidationResult {
  const host = request.headers.get("host") || "";
  const origin = request.headers.get("origin");

  // Verify Host header resolves to loopback
  let hostName = host;
  try {
    hostName = new URL(`http://${host}`).hostname;
  } catch {
    hostName = host.replace(/:\d+$/, "");
  }

  if (!isLoopbackAddress(hostName)) {
    return {
      authenticated: false,
      reason: `Disallowed host: "${host}". Must be 127.0.0.1, ::1, or localhost.`,
    };
  }

  // Verify Origin header if present (e.g. POST requests)
  if (origin) {
    try {
      const originUrl = new URL(origin);
      if (!isLoopbackAddress(originUrl.hostname)) {
        return {
          authenticated: false,
          reason: `Disallowed origin: "${origin}". Must be 127.0.0.1, ::1, or localhost.`,
        };
      }
    } catch {
      return {
        authenticated: false,
        reason: `Invalid Origin header: "${origin}"`,
      };
    }
  }

  // Check secret token if required
  if (requireAuthToken) {
    const headerToken =
      request.headers.get("x-renderer-auth-token") ||
      request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
    const url = new URL(request.url);
    const queryToken = url.searchParams.get("token");
    const suppliedToken = headerToken || queryToken;

    if (!suppliedToken || !constantTimeEqual(suppliedToken, SERVER_LAUNCH_SECRET)) {
      return {
        authenticated: false,
        reason: "Invalid or missing renderer authentication secret token.",
      };
    }
  }

  return { authenticated: true };
}

export function assertLoopbackRequest(request: Request, requireAuthToken = false): void {
  const result = validateLoopbackRequest(request, requireAuthToken);
  if (!result.authenticated) {
    throw new AuthenticationError(result.reason || "Loopback authentication failed");
  }
}

/**
 * Route-handler gate: returns a 403 Response when the request is not from a
 * loopback Host/Origin, or null when it may proceed. Intended as the FIRST
 * line of every handler:
 *
 *   const denied = requireLoopback(request);
 *   if (denied) return denied;
 */
export function requireLoopback(request: Request, requireAuthToken = false): Response | null {
  const result = validateLoopbackRequest(request, requireAuthToken);
  if (!result.authenticated) {
    return NextResponse.json({ error: result.reason }, { status: 403 });
  }
  return null;
}
