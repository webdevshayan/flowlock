import { getStore } from "@/lib/storage";
import { errorResponse, handleRoute, jsonResponse, readJsonBody } from "@/lib/http";
import { UnauthorizedError, ValidationError } from "@/lib/errors";
import { signInRateLimit } from "@/lib/config";
import { checkRateLimit, clearRateLimit } from "@/lib/rate-limit";
import {
  assertValidEmail,
  clientIpKey,
  hashPassword,
  hashToken,
  newSessionToken,
  sessionCookieHeader,
  SESSION_TTL_MS,
  verifyPassword,
} from "@/lib/auth";

export const dynamic = "force-dynamic";

/** Same generic message for unknown email and wrong password (no user enumeration). */
const INVALID_CREDENTIALS = "invalid email or password";

/**
 * Dummy scrypt hash used to equalize the timing of "unknown email" (which
 * has nothing to verify against) and "wrong password" (which runs a real
 * scrypt verify). Generated lazily on first miss; scrypt's cost dominates.
 */
let dummyPasswordHash: string | null = null;

/**
 * POST /api/auth/signin — {email, password}. 200 sets the HttpOnly session
 * cookie (30 days); 401 {"error": "invalid email or password"} otherwise.
 * Sign-in attempts are rate-limited per client IP in-memory (best-effort in
 * serverless: each warm function instance counts separately; see
 * src/lib/rate-limit.ts). On success the counter resets and the user's
 * expired sessions are cleaned up.
 */
export async function POST(request: Request): Promise<Response> {
  return handleRoute(async () => {
    const ipKey = clientIpKey(request);
    const { limit, windowMs } = signInRateLimit();
    const rate = checkRateLimit(`signin:${ipKey}`, limit, windowMs);
    if (!rate.ok) {
      return errorResponse(429, "too many sign-in attempts; try again later", {
        "retry-after": String(rate.retryAfterSeconds),
      });
    }

    const body = (await readJsonBody(request)) as Record<string, unknown>;
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      throw new ValidationError("request body must be a JSON object");
    }
    const email = assertValidEmail(body["email"]);
    if (typeof body["password"] !== "string") {
      throw new ValidationError("password must be a string");
    }
    const password = body["password"];

    const store = getStore();
    await store.init();
    const user = await store.getUserByEmail(email);
    const storedHash = user?.password_hash ?? (await dummyHash());
    const ok = await verifyPassword(password, storedHash);
    if (user === null || !ok) {
      throw new UnauthorizedError(INVALID_CREDENTIALS);
    }

    clearRateLimit(`signin:${ipKey}`);
    await store.deleteExpiredSessions(user.id, Date.now());
    const token = newSessionToken();
    await store.createSession(user.id, hashToken(token), Date.now() + SESSION_TTL_MS);
    return jsonResponse({ user: { email: user.email, role: user.role } }, {
      status: 200,
      headers: { "set-cookie": sessionCookieHeader(token) },
    });
  });
}

async function dummyHash(): Promise<string> {
  dummyPasswordHash ??= await hashPassword("flowlock-timing-equalizer-dummy");
  return dummyPasswordHash;
}
