/**
 * Small helpers shared by every route handler.
 */

import { ValidationError, NotFoundError, ConflictError, UnauthorizedError } from "./errors";

export function jsonResponse(
  data: unknown,
  init?: { status?: number; headers?: Record<string, string> }
): Response {
  return new Response(JSON.stringify(data, null, 2), {
    status: init?.status ?? 200,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...(init?.headers ?? {}),
    },
  });
}

export function errorResponse(
  status: number,
  message: string,
  headers?: Record<string, string>
): Response {
  return jsonResponse({ error: message }, { status, headers });
}

/**
 * The core flowlock contract: workflow, revision and run records are
 * append-only. Any mutation attempt gets a 405 with this body and an
 * Allow header listing the methods the endpoint actually supports.
 */
export function immutableResponse(allow: readonly string[]): Response {
  return errorResponse(405, "immutable by design", { Allow: allow.join(", ") });
}

export async function readJsonBody(request: Request): Promise<unknown> {
  const text = await request.text();
  if (text.trim() === "") return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new ValidationError("request body is not valid JSON");
  }
}

/**
 * Read a request body as raw text (for webhook hooks): JSON bodies are parsed,
 * anything else is wrapped as {raw: "..."} so workflows always get an object.
 */
export async function readHookInput(request: Request): Promise<unknown> {
  const text = await request.text();
  if (text.trim() === "") return {};
  const contentType = request.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return { raw: text };
    }
  }
  return { raw: text };
}

/** Wrap a handler body: map domain errors to HTTP statuses, log the rest. */
export async function handleRoute(fn: () => Promise<Response>): Promise<Response> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof ValidationError) {
      return errorResponse(400, err.message);
    }
    if (err instanceof NotFoundError) {
      return errorResponse(404, err.message);
    }
    if (err instanceof ConflictError) {
      return errorResponse(409, err.message);
    }
    if (err instanceof UnauthorizedError) {
      return errorResponse(401, err.message);
    }
    console.error("[flowlock] unhandled route error:", err);
    return errorResponse(500, "internal error");
  }
}
