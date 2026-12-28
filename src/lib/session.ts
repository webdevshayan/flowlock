/**
 * Session resolution for route handlers: cookie -> token -> store lookup.
 * Framework-free (plain Request), so it is directly testable with vitest.
 * Server components use session-server.ts instead, which reads the cookie
 * via next/headers.
 */

import { hashToken, tokenFromRequest } from "./auth";
import { NotFoundError, UnauthorizedError } from "./errors";
import { getStore } from "./storage";
import type { Store } from "./store/types";

export interface SessionUser {
  userId: string;
  email: string;
  role: "owner" | "member";
  sessionId: string;
  /** Epoch ms after which the session is invalid. */
  expiresAt: number;
}

/**
 * Resolve the signed-in user from a request's session cookie, or null.
 * Expired sessions are invalid (expired rows are cleaned up lazily on the
 * next successful sign-in for that user).
 */
export async function getSessionUser(
  request: Request,
  store: Store = getStore()
): Promise<SessionUser | null> {
  const token = tokenFromRequest(request);
  if (token === null) return null;
  const session = await store.getSessionByTokenHash(hashToken(token));
  if (session === null) return null;
  if (session.expires_at <= Date.now()) return null;
  const user = await store.getUser(session.user_id);
  if (user === null) return null;
  return {
    userId: user.id,
    email: user.email,
    role: user.role,
    sessionId: session.id,
    expiresAt: session.expires_at,
  };
}

/**
 * Guard for endpoints that require a sign-in. Throws UnauthorizedError,
 * which handleRoute maps to 401 {"error": "sign in required"}.
 */
export async function requireSessionUser(request: Request, store?: Store): Promise<SessionUser> {
  const user = await getSessionUser(request, store);
  if (user === null) {
    throw new UnauthorizedError("sign in required");
  }
  return user;
}

/**
 * Visibility rule: a workflow is visible when the signed-in user created it
 * or when it is legacy/unowned (user_id IS NULL — backfill compatibility,
 * visible to any signed-in user). Foreign workflows 404 like unknown ones so
 * the API never leaks which ids exist.
 */
export function assertWorkflowVisible(
  user: SessionUser,
  workflow: { user_id: string | null }
): void {
  if (workflow.user_id !== null && workflow.user_id !== user.userId) {
    throw new NotFoundError(`workflow not found`);
  }
}
