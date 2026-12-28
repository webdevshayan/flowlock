/**
 * Error types shared across the engine, stores, and API routes.
 * Every error carries a stable `name` so handlers can map it to an
 * HTTP status without instanceof chains across module copies.
 */

export class ValidationError extends Error {
  override name = "ValidationError";
  constructor(message: string) {
    super(message);
  }
}

export class NotFoundError extends Error {
  override name = "NotFoundError";
  constructor(message: string) {
    super(message);
  }
}

export class ConflictError extends Error {
  override name = "ConflictError";
  constructor(message: string) {
    super(message);
  }
}

/** Thrown when an endpoint requires a session and none (or an expired one) was presented. */
export class UnauthorizedError extends Error {
  override name = "UnauthorizedError";
  constructor(message: string) {
    super(message);
  }
}

/** Thrown when an outbound HTTP request targets a non-public address. */
export class SsrfError extends Error {
  override name = "SsrfError";
  constructor(message: string) {
    super(message);
  }
}

/** Thrown when a step exceeds its per-step timeout. */
export class StepTimeoutError extends Error {
  override name = "StepTimeoutError";
  constructor(stepType: string, timeoutMs: number) {
    super(`step "${stepType}" exceeded its ${timeoutMs}ms timeout`);
  }
}

/** Thrown when a definition would execute more nodes than allowed. */
export class MaxStepsError extends Error {
  override name = "MaxStepsError";
  constructor(limit: number) {
    super(`max steps exceeded: definition tried to execute more than ${limit} steps`);
  }
}

/** Thrown when a template references a context path that does not resolve. */
export class UnresolvedReferenceError extends Error {
  override name = "UnresolvedReferenceError";
  constructor(reference: string) {
    super(`unresolved reference: ${reference}`);
  }
}

/** Thrown when an HTTP response body exceeds the size cap. */
export class ResponseTooLargeError extends Error {
  override name = "ResponseTooLargeError";
  constructor(limitBytes: number) {
    super(`http response exceeded the ${limitBytes} byte limit`);
  }
}
