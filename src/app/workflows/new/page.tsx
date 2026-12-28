import type { ReactNode } from "react";
import { requireUserPage } from "@/lib/session-server";
import BuilderForm from "./builder-form";
import StartVisualForm from "./start-visual-form";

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

      <h2 id="or-draw-it">Or draw it</h2>
      <p className="muted">
        Prefer a canvas? Create the workflow and build it with drag-and-drop nodes — triggers,
        HTTP requests, conditions — then deploy from the editor.
      </p>
      <StartVisualForm />
    </article>
  );
}
