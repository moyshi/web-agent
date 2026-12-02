/**
 * Typed domain errors for web-agent; `statusCode` is the HTTP status a
 * route answers with (transport/route-helpers errorResponse).
 */

export class RendererError extends Error {
  constructor(message: string, public readonly code: string, public readonly statusCode: number = 400) {
    super(message);
    this.name = "RendererError";
  }
}

export class ProtocolError extends RendererError {
  constructor(message: string, code = "PROTOCOL_VIOLATION") {
    super(`[${code}] ${message}`, code, 400);
    this.name = "ProtocolError";
  }
}

export class NotFoundError extends RendererError {
  constructor(message: string, code = "NOT_FOUND") {
    super(message, code, 404);
    this.name = "NotFoundError";
  }
}
