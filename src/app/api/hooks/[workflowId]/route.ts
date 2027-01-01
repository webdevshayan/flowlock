import { timingSafeEqual } from "node:crypto";
import { getStore } from "@/lib/storage";
import { handleRoute, immutableResponse, jsonResponse, readHookInput } from "@/lib/http";
import { ConflictError, NotFoundError } from "@/lib/errors";
import { executeRun } from "@/lib/runner";

export const dynamic = "force-dynamic";

const ALLOWED = ["POST"];

/**
 * Hook hardening:
 * - Rate limit: 10 executions per minute per workflow (in-memory, per
 *   instance on serverless; a shared store can replace this later).
 * - Optional shared secret: when FLOWLOCK_HOOK_SECRET is set, callers must
 *   send it as the `x-hook-secret` header (or `?secret=`). When unset, the
 *   unguessable workflow id remains the credential, as documented.
 */
const WINDOW_MS = 60_000;
const MAX_PER_WINDOW = 10;
const hits = new Map<string, number[]>();
function rateLimited(workflowId: string): boolean {
  const now = Date.now();
  const recent = (hits.get(workflowId) ?? []).filter((t) => now - t < WINDOW_MS);
  if (recent.length >= MAX_PER_WINDOW) {
    hits.set(workflowId, recent);
    return true;
  }
  recent.push(now);
  hits.set(workflowId, recent);
  return false;
}
function hookSecretOk(request: Request): boolean {
  const required = process.env.FLOWLOCK_HOOK_SECRET?.trim();
  if (!required) return true;
  const presented =
    request.headers.get("x-hook-secret") ?? new URL(request.url).searchParams.get("secret") ?? "";
  const a = Buffer.from(presented);
  const b = Buffer.from(required);
  return a.length === b.length && timingSafeEqual(a, b);
}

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
    if (!hookSecretOk(request)) {
      return jsonResponse({ error: "invalid or missing hook secret" }, { status: 401 });
    }
    if (rateLimited(workflowId)) {
      return jsonResponse(
        { error: "rate limit exceeded for this workflow (10 per minute)" },
        { status: 429, headers: { "retry-after": "60" } },
      );
    }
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
