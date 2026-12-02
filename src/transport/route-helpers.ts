/** Shared route-handler pieces: JSON body parsing and `{ error }` responses. */

import { NextResponse } from "next/server";
import { RendererError } from "@/shared/errors";

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** `{ error }` with the given status. */
export function jsonError(message: string, status: number): NextResponse {
  return NextResponse.json({ error: message }, { status });
}

/** `{ error }` with the error's own status (NotFoundError → 404, ProtocolError → 400), else `fallback`. */
export function errorResponse(err: unknown, fallback = 500): NextResponse {
  return jsonError(errorMessage(err), err instanceof RendererError ? err.statusCode : fallback);
}

/** The request's JSON object body, or a 400 Response (invalid JSON, or not an object). */
export async function readJsonObject(request: Request): Promise<Record<string, unknown> | NextResponse> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonError("Invalid JSON body", 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return jsonError("The JSON body must be an object", 400);
  }
  return body as Record<string, unknown>;
}

/** A non-empty string, else undefined (ids from untrusted bodies). */
export function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}
