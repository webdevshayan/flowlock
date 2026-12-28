import { getStore } from "@/lib/storage";
import { handleRoute, jsonResponse, readJsonBody } from "@/lib/http";
import { NotFoundError, ValidationError } from "@/lib/errors";
import { assertWorkflowVisible, requireSessionUser } from "@/lib/session";
import { parseLayout } from "@/lib/graph";

export const dynamic = "force-dynamic";

const ALLOWED = ["GET", "PUT"];
/** Hard cap on the serialized layout (100 nodes * positions, plenty). */
const MAX_LAYOUT_CHARS = 50_000;

interface RouteContext {
  params: Promise<{ id: string }>;
}

/**
 * Visual-editor canvas positions. Layout is UI state (like schedules), not
 * immutable revision data: GET returns the saved map, PUT replaces it.
 */
export async function GET(request: Request, context: RouteContext): Promise<Response> {
  return handleRoute(async () => {
    const user = await requireSessionUser(request);
    const { id } = await context.params;
    const store = getStore();
    await store.init();
    const workflow = await store.getWorkflow(id);
    if (workflow === null) {
      throw new NotFoundError(`workflow ${id} not found`);
    }
    assertWorkflowVisible(user, workflow);
    const layout = await store.getLayout(id);
    return jsonResponse({ layout: layout ?? {} });
  });
}

export async function PUT(request: Request, context: RouteContext): Promise<Response> {
  return handleRoute(async () => {
    const user = await requireSessionUser(request);
    const { id } = await context.params;
    const store = getStore();
    await store.init();
    const workflow = await store.getWorkflow(id);
    if (workflow === null) {
      throw new NotFoundError(`workflow ${id} not found`);
    }
    assertWorkflowVisible(user, workflow);

    const body = await readJsonBody(request);
    if (body === null || typeof body !== "object" || Array.isArray(body)) {
      throw new ValidationError("request body must be a JSON object");
    }
    const rawLayout = (body as Record<string, unknown>)["layout"];
    if (rawLayout === undefined) {
      throw new ValidationError("request body must contain a layout object");
    }
    const serialized = JSON.stringify(rawLayout);
    if (serialized.length > MAX_LAYOUT_CHARS) {
      throw new ValidationError(`layout is larger than ${MAX_LAYOUT_CHARS} chars`);
    }
    const layout = parseLayout(rawLayout);
    await store.saveLayout(id, layout);
    return jsonResponse({ saved: true, layout });
  });
}

export async function POST(): Promise<Response> {
  return handleRoute(async () => {
    return new Response(JSON.stringify({ error: "immutable by design" }), {
      status: 405,
      headers: { Allow: ALLOWED.join(", "), "content-type": "application/json" },
    });
  });
}

export async function DELETE(): Promise<Response> {
  return handleRoute(async () => {
    return new Response(JSON.stringify({ error: "immutable by design" }), {
      status: 405,
      headers: { Allow: ALLOWED.join(", "), "content-type": "application/json" },
    });
  });
}
