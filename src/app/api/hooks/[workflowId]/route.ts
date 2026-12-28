import { getStore } from "@/lib/storage";
import { handleRoute, immutableResponse, jsonResponse, readHookInput } from "@/lib/http";
import { ConflictError, NotFoundError } from "@/lib/errors";
import { executeRun } from "@/lib/runner";

export const dynamic = "force-dynamic";

const ALLOWED = ["POST"];

interface RouteContext {
  params: Promise<{ workflowId: string }>;
}

/**
 * Webhook entry point: executes the workflow's LATEST revision with the
 * request body as run input. Unknown workflow -> 404. Workflows without a
 * webhook trigger (or without revisions) -> 409.
 */
export async function POST(request: Request, context: RouteContext): Promise<Response> {
  return handleRoute(async () => {
    const { workflowId } = await context.params;
    const store = getStore();
    await store.init();
    const workflow = await store.getWorkflow(workflowId);
    if (workflow === null) {
      throw new NotFoundError(`workflow ${workflowId} not found`);
    }
    const latest = await store.getLatestRevision(workflowId);
    if (latest === null) {
      throw new ConflictError(`workflow ${workflowId} has no revisions yet; deploy one first`);
    }
    const firstNode = latest.definition.nodes[0];
    if (firstNode === undefined || firstNode.type !== "trigger" || firstNode.trigger !== "webhook") {
      throw new ConflictError(
        `workflow ${workflowId} latest revision does not expose a webhook trigger`
      );
    }
    const input = await readHookInput(request);
    const run = await executeRun(workflowId, latest.id, input);
    // The hook itself succeeded; the workflow outcome is in run.status.
    return jsonResponse({ run }, { status: 200 });
  });
}

export async function GET(): Promise<Response> {
  return immutableResponse(ALLOWED);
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
