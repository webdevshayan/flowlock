import { NextResponse } from "next/server";
import { getStore } from "@/lib/storage";
import { handleRoute, immutableResponse, jsonResponse } from "@/lib/http";
import { NotFoundError, ValidationError } from "@/lib/errors";
import { parseCreateRevisionBody } from "@/lib/validate";

export const dynamic = "force-dynamic";

const ALLOWED = ["GET", "POST"];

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
    return jsonResponse({ revisions });
  });
}

/**
 * Deploy a new revision. Two body shapes are accepted:
 * - JSON (API clients): {definition, note?}
 * - form-encoded (the read-only UI deploy form): redirect back to the page.
 */
export async function POST(request: Request, context: RouteContext): Promise<Response> {
  return handleRoute(async () => {
    const { id } = await context.params;
    const store = getStore();
    await store.init();
    const workflow = await store.getWorkflow(id);
    if (workflow === null) {
      throw new NotFoundError(`workflow ${id} not found`);
    }

    const contentType = request.headers.get("content-type") ?? "";
    const isForm =
      contentType.includes("application/x-www-form-urlencoded") ||
      contentType.includes("multipart/form-data");

    if (isForm) {
      const formData = await request.formData();
      let definitionRaw: unknown;
      try {
        definitionRaw = JSON.parse(String(formData.get("definition") ?? "")) as unknown;
      } catch {
        throw new ValidationError("definition field is not valid JSON");
      }
      const noteValue = formData.get("note");
      const note = typeof noteValue === "string" && noteValue.trim() !== "" ? noteValue.trim() : null;
      const parsed = parseCreateRevisionBody({ definition: definitionRaw, note });
      const revision = await store.createRevision(id, parsed.definition, parsed.note);
      const redirectUrl = new URL(
        `/workflows/${id}?deployed=${revision.rev}`,
        new URL(request.url).origin
      );
      return NextResponse.redirect(redirectUrl, { status: 303 });
    }

    let body: unknown;
    try {
      body = (await request.json()) as unknown;
    } catch {
      throw new ValidationError("request body is not valid JSON");
    }
    const parsed = parseCreateRevisionBody(body);
    const revision = await store.createRevision(id, parsed.definition, parsed.note);
    return jsonResponse({ revision }, { status: 201 });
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
