import { getStore } from "@/lib/storage";
import { handleRoute, immutableResponse, jsonResponse, readJsonBody } from "@/lib/http";
import { parseCreateWorkflowBody } from "@/lib/validate";

export const dynamic = "force-dynamic";

const ALLOWED = ["GET", "POST"];

export async function GET(): Promise<Response> {
  return handleRoute(async () => {
    const store = getStore();
    await store.init();
    const workflows = await store.listWorkflows();
    const counts = await store.revisionCounts();
    return jsonResponse({
      workflows: workflows.map((workflow) => ({
        ...workflow,
        revision_count: counts[workflow.id] ?? 0,
      })),
    });
  });
}

export async function POST(request: Request): Promise<Response> {
  return handleRoute(async () => {
    const body = await readJsonBody(request);
    const parsed = parseCreateWorkflowBody(body);
    const store = getStore();
    await store.init();
    const workflow = await store.createWorkflow(parsed.name);
    const revision =
      parsed.definition !== null
        ? await store.createRevision(workflow.id, parsed.definition, parsed.note)
        : null;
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
