import { getStore } from "@/lib/storage";
import { handleRoute, jsonResponse } from "@/lib/http";
import { clearSessionCookieHeader } from "@/lib/auth";
import { getSessionUser } from "@/lib/session";

export const dynamic = "force-dynamic";

/**
 * POST /api/auth/signout — deletes the session (store row) and clears the
 * cookie. Idempotent: no session or an unknown/expired one still returns ok.
 * Accepts both fetch-style JSON calls and the header's plain HTML form post
 * (form-encoded posts redirect back to the sign-in page, 303).
 */
export async function POST(request: Request): Promise<Response> {
  return handleRoute(async () => {
    const store = getStore();
    await store.init();
    const user = await getSessionUser(request, store);
    if (user !== null) {
      await store.deleteSession(user.sessionId);
    }
    const contentType = request.headers.get("content-type") ?? "";
    const isForm =
      contentType.includes("application/x-www-form-urlencoded") ||
      contentType.includes("multipart/form-data");
    if (isForm) {
      return new Response(null, {
        status: 303,
        headers: {
          location: "/signin",
          "set-cookie": clearSessionCookieHeader(),
        },
      });
    }
    return jsonResponse({ ok: true }, {
      status: 200,
      headers: { "set-cookie": clearSessionCookieHeader() },
    });
  });
}
