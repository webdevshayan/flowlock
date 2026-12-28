import { getStore } from "@/lib/storage";
import { handleRoute, immutableResponse, jsonResponse, readJsonBody } from "@/lib/http";
import { ConflictError, NotFoundError, ValidationError } from "@/lib/errors";
import { parseCreateRunBody } from "@/lib/validate";
import { executeRun } from "@/lib/runner";
import { assertWorkflowVisible, requireSessionUser } from "@/lib/session";

export const dynamic = "force-dynamic";

const ALLOWED = ["GET", "POST"];

interface RouteContext {
  params: Promise<{ id: string }>;
}

export async function GET(request: Request, context: RouteContext): Promise<Response> {
  return handleRoute(async () => {
    const user = await requireSessionUser(request);
    const { id } = await context.params;
    const revisionId = new URL(request.url).searchParams.get("revision_id");
    const store = getStore();
    await store.init();
    const workflow = await store.getWorkflow(id);
    if (workflow === null) {
      throw new NotFoundError(`workflow ${id} not found`);
    }
    assertWorkflowVisible(user, workflow);
    const runs = await store.listRuns(id, revisionId ?? undefined);
    return jsonResponse({ runs });
  });
}

/**
 * Execute a run, defaulting to the latest revision. Pin an older revision
 * with {revision_id}. Runs synchronously; the response carries the final
 * run record including the per-step audit log.
 */
export async function POST(request: Request, context: RouteContext): Promise<Response> {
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
    const parsed = parseCreateRunBody(body);
    let revisionId: string;
    if (parsed.revision_id !== null) {
      const revision = await store.getRevision(parsed.revision_id);
      if (revision === null || revision.workflow_id !== id) {
        throw new ValidationError(`revision ${parsed.revision_id} does not belong to workflow ${id}`);
      }
      revisionId = revision.id;
    } else {
      const latest = await store.getLatestRevision(id);
      if (latest === null) {
        throw new ConflictError(`workflow ${id} has no revisions yet; deploy one first`);
      }
      revisionId = latest.id;
    }
    const run = await executeRun(id, revisionId, parsed.input);
    return jsonResponse({ run }, { status: 201 });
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
