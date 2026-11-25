/**
 * Typed domain errors for web-agent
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

export class PolicyViolationError extends RendererError {
  constructor(message: string, code = "POLICY_VIOLATION") {
    super(message, code, 403);
    this.name = "PolicyViolationError";
  }
}

export class AuthenticationError extends RendererError {
  constructor(message: string, code = "UNAUTHORIZED") {
    super(message, code, 401);
    this.name = "AuthenticationError";
  }
}

export class StaleRequestError extends RendererError {
  constructor(message: string, code = "STALE_REQUEST") {
    super(message, code, 409);
    this.name = "StaleRequestError";
  }
}

export class IdempotencyConflictError extends RendererError {
  constructor(message: string, code = "IDEMPOTENCY_CONFLICT") {
    super(message, code, 409);
    this.name = "IdempotencyConflictError";
  }
}

export class NotFoundError extends RendererError {
  constructor(message: string, code = "NOT_FOUND") {
    super(message, code, 404);
    this.name = "NotFoundError";
  }
}
