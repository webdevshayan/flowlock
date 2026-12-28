import { getStore } from "@/lib/storage";
import { handleRoute, immutableResponse, jsonResponse } from "@/lib/http";
import { NotFoundError } from "@/lib/errors";

export const dynamic = "force-dynamic";

const ALLOWED = ["GET"];

interface RouteContext {
  params: Promise<{ id: string }>;
}

export async function GET(_request: Request, context: RouteContext): Promise<Response> {
  return handleRoute(async () => {
    const { id } = await context.params;
    const store = getStore();
    await store.init();
    const workflow = await store.getWorkflow(id);
    if (workflow === null) {
      throw new NotFoundError(`workflow ${id} not found`);
    }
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
