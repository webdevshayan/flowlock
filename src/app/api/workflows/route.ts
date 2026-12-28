import { getStore } from "@/lib/storage";
import { handleRoute, immutableResponse, jsonResponse, readJsonBody } from "@/lib/http";
import { parseCreateWorkflowBody } from "@/lib/validate";
import { requireSessionUser } from "@/lib/session";
import { syncSchedule } from "@/lib/scheduler";

export const dynamic = "force-dynamic";

const ALLOWED = ["GET", "POST"];

export async function GET(request: Request): Promise<Response> {
  return handleRoute(async () => {
    const user = await requireSessionUser(request);
    const store = getStore();
    await store.init();
    // Only the user's own workflows plus legacy/unowned (user_id NULL) ones.
    const workflows = await store.listWorkflows(user.userId);
    const counts = await store.revisionCounts();
    return jsonResponse({
      workflows: workflows.map((workflow) => ({
        ...workflow,
        revision_count: counts[workflow.id] ?? 0,
      })),
    });
  });
}

/**
 * Create a workflow. Body: {name, definition?, note?} where definition is
 * either the canonical {nodes: [...]} or the interactive builder's
 * {trigger, steps} shape (both validated the same way). A definition deploys
 * revision 1 with creation and, when its trigger is `schedule`, installs the
 * workflow's schedule row (next_run_at computed from now).
 */
export async function POST(request: Request): Promise<Response> {
  return handleRoute(async () => {
    const user = await requireSessionUser(request);
    const body = await readJsonBody(request);
    const parsed = parseCreateWorkflowBody(body);
    const store = getStore();
    await store.init();
    const workflow = await store.createWorkflow(parsed.name, user.userId);
    const revision =
      parsed.definition !== null
        ? await store.createRevision(workflow.id, parsed.definition, parsed.note)
        : null;
    if (revision !== null) {
      await syncSchedule(store, workflow.id, revision.id, revision.definition);
    }
    return jsonResponse({ workflow, revision }, { status: 201 });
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
