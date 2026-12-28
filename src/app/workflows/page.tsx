import Link from "next/link";
import { getStore } from "@/lib/storage";
import { requireUserPage } from "@/lib/session-server";
import { computeNextRunMs, describeSpec } from "@/lib/scheduler";
import type { ScheduleSpec, TriggerNode } from "@/lib/schema";

export const dynamic = "force-dynamic";

/**
 * Workflows list: the signed-in user's own workflows plus legacy/unowned
 * ones, with a per-workflow trigger summary so scheduled ("listening")
 * workflows are visible at a glance.
 */
export default async function WorkflowsPage() {
  const user = await requireUserPage("/workflows");
  const store = getStore();
  await store.init();
  const workflows = await store.listWorkflows(user.userId);
  const counts = await store.revisionCounts();
  const latestRevisions = await store.latestRevisions();
  const schedules = await store.listSchedules();
  const scheduleByWorkflow = new Map(schedules.map((schedule) => [schedule.workflow_id, schedule]));

  function triggerSummary(workflowId: string): string {
    const latest = latestRevisions[workflowId];
    if (latest === undefined) return "no revisions";
    const trigger = latest.definition.nodes[0];
    if (trigger === undefined || trigger.type !== "trigger") return "unknown";
    const node: TriggerNode = trigger;
    if (node.trigger === "schedule") {
      const spec: ScheduleSpec | undefined = node.spec;
      // Prefer the engine's stored next_run_at; fall back to a fresh compute
      // if the schedule row has not been synced for this revision yet.
      const schedule = scheduleByWorkflow.get(workflowId);
      const nextMs =
        schedule !== undefined && schedule.revision_id === latest.id
          ? schedule.next_run_at
          : spec !== undefined
            ? computeNextRunMs(spec, Date.now())
            : null;
      const nextText =
        nextMs !== null ? `next run ${new Date(nextMs).toISOString().replace(".000Z", "Z")}` : "no upcoming fire";
      return `schedule (${spec !== undefined ? describeSpec(spec) : "invalid spec"}) — ${nextText}`;
    }
    return node.trigger;
  }

  return (
    <article>
      <h1>Workflows</h1>
      <p className="muted">
        Your automations. Deploy changes by adding a new revision — nothing is ever edited in
        place. Create a new one with the <Link href="/workflows/new">automation builder</Link> or
        start from the <Link href="/workflows/new#or-draw-it">visual editor</Link>.
      </p>
      {workflows.length === 0 ? (
        <p>
          No workflows yet. Build one with the{" "}
          <Link href="/workflows/new">automation builder</Link>, draw one in the{" "}
          <Link href="/workflows/new">visual editor</Link>, or POST to{" "}
          <code>/api/workflows</code> (see the <Link href="/">quick start</Link>).
        </p>
      ) : (
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th>Name</th>
                <th>Trigger</th>
                <th>Revisions</th>
                <th>Created</th>
                <th>Id</th>
                <th>Open</th>
              </tr>
            </thead>
            <tbody>
              {workflows.map((workflow) => (
                <tr key={workflow.id}>
                  <td>
                    <Link href={`/workflows/${workflow.id}`}>{workflow.name}</Link>
                  </td>
                  <td>{triggerSummary(workflow.id)}</td>
                  <td>{counts[workflow.id] ?? 0}</td>
                  <td>{workflow.created_at}</td>
                  <td className="mono">{workflow.id}</td>
                  <td>
                    <Link href={`/workflows/${workflow.id}`}>detail</Link>
                    {" · "}
                    <Link href={`/workflows/${workflow.id}/edit`}>editor</Link>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </article>
  );
}
