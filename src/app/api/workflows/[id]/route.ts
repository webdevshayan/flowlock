import { getStore } from "@/lib/storage";
import { handleRoute, immutableResponse, jsonResponse } from "@/lib/http";
import { NotFoundError } from "@/lib/errors";
import { assertWorkflowVisible, requireSessionUser } from "@/lib/session";

export const dynamic = "force-dynamic";

const ALLOWED = ["GET"];

interface RouteContext {
  params: Promise<{ id: string }>;
}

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
    // Foreign workflows 404 like unknown ones (no existence leak).
    assertWorkflowVisible(user, workflow);
    const revisions = await store.listRevisions(id);
    return jsonResponse({ workflow, revisions });
  });
}

export async function PATCH(): Promise<Response> {
  return immutableResponse(ALLOWED);
}

export async function PUT(): Promise<Response> {
  return immutableResponse(ALLOWED);
}

export async function DELETE(): Promise<Response> {
  return immutableResponse(ALLOWED);
}
