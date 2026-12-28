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
    const run = await store.getRun(id);
    if (run === null) {
      throw new NotFoundError(`run ${id} not found`);
    }
    // Visibility follows the run's workflow: own or legacy/unowned only.
    const workflow = await store.getWorkflow(run.workflow_id);
    if (workflow === null) {
      throw new NotFoundError(`run ${id} not found`);
    }
    assertWorkflowVisible(user, workflow);
    return jsonResponse({ run });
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

export async function POST(): Promise<Response> {
  return immutableResponse(ALLOWED);
}
