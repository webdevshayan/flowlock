import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { getStore } from "@/lib/storage";
import { requireUserPage } from "@/lib/session-server";
import { definitionToGraph, type LayoutMap } from "@/lib/graph";
import type { Definition } from "@/lib/schema";
import GraphEditor from "./graph-editor";

export const dynamic = "force-dynamic";

interface PageProps {
  params: Promise<{ id: string }>;
}

/** Absolute origin from the incoming request (host + forwarded proto). */
async function requestOrigin(): Promise<string> {
  const headerList = await headers();
  const host = headerList.get("host") ?? "localhost:3000";
  const proto = headerList.get("x-forwarded-proto") ?? (host.startsWith("localhost") ? "http" : "https");
  return `${proto}://${host}`;
}

/**
 * Visual editor host page: loads the workflow's latest revision and saved
 * canvas layout, then hands everything to the client editor. The editor
 * deploys new revisions; it never edits existing ones.
 */
export default async function WorkflowEditorPage({ params }: PageProps) {
  const { id } = await params;
  const user = await requireUserPage(`/workflows/${id}/edit`);

  const store = getStore();
  await store.init();

  const workflow = await store.getWorkflow(id);
  if (workflow === null) notFound();
  // Foreign workflows look like unknown ones: 404, no existence leak.
  if (workflow.user_id !== null && workflow.user_id !== user.userId) notFound();

  const revisions = await store.listRevisions(id);
  const latest = revisions.length > 0 ? (revisions[revisions.length - 1] ?? null) : null;
  const latestRev = latest !== null ? latest.rev : null;

  const layout: LayoutMap = (await store.getLayout(id)) ?? {};

  let initialDefinition: Definition | null = null;
  let loadWarning: string | null = null;
  if (latest !== null) {
    try {
      // Decompile (and validate on the fly); an empty definition means the
      // editor starts from the starter graph instead.
      if (latest.definition.nodes.length > 0) {
        definitionToGraph(latest.definition, id);
        initialDefinition = latest.definition;
      }
    } catch (err) {
      loadWarning =
        `The latest revision (rev ${latest.rev}) could not be opened on the canvas: ${
          err instanceof Error ? err.message : String(err)
        }. The editor starts from a blank flow; deploying will add a new revision.`;
    }
  }

  const origin = await requestOrigin();

  return (
    <GraphEditor
      workflowId={id}
      name={workflow.name}
      origin={origin}
      initialDefinition={initialDefinition}
      initialLayout={layout}
      latestRev={latestRev}
      loadWarning={loadWarning}
    />
  );
}
