import { getStore } from "@/lib/storage";
import { handleRoute, jsonResponse } from "@/lib/http";
import { getSessionUser } from "@/lib/session";

export const dynamic = "force-dynamic";

/** GET /api/auth/me — {email, role} for the current session, or 401. */
export async function GET(request: Request): Promise<Response> {
  return handleRoute(async () => {
    const store = getStore();
    await store.init();
    const user = await getSessionUser(request, store);
    if (user === null) {
      return jsonResponse({ error: "sign in required" }, { status: 401 });
    }
    return jsonResponse({ email: user.email, role: user.role });
  });
}
