/**
 * Session resolution for server components (layout, pages): reads the
 * session cookie via next/headers and reuses the same store lookup as the
 * route handlers. Pages redirect unauthenticated visitors to
 * /signin?next=<path>; see requireUserPage().
 */

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { hashToken, SESSION_COOKIE } from "./auth";
import { getStore } from "./storage";
import type { SessionUser } from "./session";

/** Resolve the signed-in user from the request cookies, or null. */
export async function getCurrentUser(): Promise<SessionUser | null> {
  const cookieStore = await cookies();
  const token = cookieStore.get(SESSION_COOKIE)?.value;
  if (token === undefined || token === "") return null;
  const store = getStore();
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
 * Page guard: redirect to /signin?next=<path> when no session. The path is
 * NOT validated here (it becomes a query parameter, not a redirect target
 * chosen by the server); the sign-in page only follows same-site paths that
 * start with "/" and are not "//".
 */
export async function requireUserPage(nextPath: string): Promise<SessionUser> {
  const user = await getCurrentUser();
  if (user === null) {
    redirect(`/signin?next=${encodeURIComponent(nextPath)}`);
  }
  return user;
}
