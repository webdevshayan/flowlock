import type { ReactNode } from "react";
import { requireUserPage } from "@/lib/session-server";
import BuilderForm from "./builder-form";

export const dynamic = "force-dynamic";

export default async function NewWorkflowPage(): Promise<ReactNode> {
  await requireUserPage("/workflows/new");

  return (
    <article>
      <h1>Create automation</h1>
      <p className="muted">
        Pick a trigger, add steps, and watch the JSON preview update as you type. Submitting
        creates the workflow and deploys revision 1 in one shot — every later change is a new
        revision, never an edit.
      </p>
      <BuilderForm />
    </article>
  );
}
