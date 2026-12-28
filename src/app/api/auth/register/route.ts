import { getStore } from "@/lib/storage";
import { handleRoute, jsonResponse, readJsonBody } from "@/lib/http";
import { ConflictError, ValidationError } from "@/lib/errors";
import { registrationOpen } from "@/lib/config";
import {
  assertPasswordShape,
  assertValidEmail,
  hashPassword,
  hashToken,
  newSessionToken,
  sessionCookieHeader,
  SESSION_TTL_MS,
} from "@/lib/auth";

export const dynamic = "force-dynamic";

/**
 * POST /api/auth/register — {email, password}. Valid email, password >= 10
 * chars. The FIRST user becomes role "owner"; everyone after is "member".
 * 409 when the email is taken, or when FLOWLOCK_REGISTRATION=closed (see
 * README: set it after creating your owner account). Creating an account
 * also signs the user in (session cookie), so the builder is usable right
 * after the form succeeds.
 */
export async function POST(request: Request): Promise<Response> {
  return handleRoute(async () => {
    if (!registrationOpen()) {
      throw new ConflictError(
        "registration is closed on this instance (FLOWLOCK_REGISTRATION=closed); ask the owner for an account"
      );
    }
    const body = await readJsonBody(request);
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      throw new ValidationError("request body must be a JSON object");
    }
    const record = body as Record<string, unknown>;
    const email = assertValidEmail(record["email"]);
    const password = assertPasswordShape(record["password"]);

    const store = getStore();
    await store.init();
    const hash = await hashPassword(password);
    const role = (await store.countUsers()) === 0 ? "owner" : "member";
    const user = await store.createUser(email, hash, role);

    const token = newSessionToken();
    await store.createSession(user.id, hashToken(token), Date.now() + SESSION_TTL_MS);
    return jsonResponse({ user: { id: user.id, email: user.email, role: user.role } }, {
      status: 201,
      headers: { "set-cookie": sessionCookieHeader(token) },
    });
  });
}
