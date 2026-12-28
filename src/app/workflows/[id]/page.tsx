import Link from "next/link";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { getStore } from "@/lib/storage";
import { requireUserPage } from "@/lib/session-server";
import { computeNextRunMs, describeSpec } from "@/lib/scheduler";
import type { RevisionRecord, ScheduleRecord } from "@/lib/store/types";
import type { TriggerNode } from "@/lib/schema";
import CopyButton from "./copy-button";
import RunNowButton from "./run-now-button";

export const dynamic = "force-dynamic";

interface PageProps {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

function firstParam(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/** Absolute webhook URL from the incoming request (host + forwarded proto). */
async function webhookOrigin(): Promise<string> {
  const headerList = await headers();
  const host = headerList.get("host") ?? "localhost:3000";
  const proto = headerList.get("x-forwarded-proto") ?? (host.startsWith("localhost") ? "http" : "https");
  return `${proto}://${host}`;
}

export default async function WorkflowDetailPage({ params, searchParams }: PageProps) {
  const { id } = await params;
  const search = await searchParams;
  const user = await requireUserPage(`/workflows/${id}`);

  const store = getStore();
  await store.init();

  const workflow = await store.getWorkflow(id);
  if (workflow === null) notFound();
  // Foreign workflows look like unknown ones: 404, no existence leak.
  if (workflow.user_id !== null && workflow.user_id !== user.userId) notFound();

  const revisions = await store.listRevisions(id);
  const requestedRevision = firstParam(search["revision"]);
  const selected: RevisionRecord | null =
    (requestedRevision !== undefined
      ? (revisions.find((revision) => revision.id === requestedRevision) ?? null)
      : null) ?? (revisions.length > 0 ? (revisions[revisions.length - 1] ?? null) : null);

  const deployedRev = firstParam(search["deployed"]);
  const deployError = firstParam(search["error"]);
  const runs = (await store.listRuns(id)).slice(0, 10);

  // Trigger-specific state from the LATEST revision (what a webhook or the
  // scheduler would execute right now).
  const latest = revisions.length > 0 ? (revisions[revisions.length - 1] ?? null) : null;
  const latestTrigger: TriggerNode | null =
    latest !== undefined && latest !== null && latest.definition.nodes[0]?.type === "trigger"
      ? (latest.definition.nodes[0] as TriggerNode)
      : null;
  let schedule: ScheduleRecord | null = null;
  let nextRunIso: string | null = null;
  if (latestTrigger?.trigger === "schedule" && latestTrigger.spec !== undefined) {
    schedule = await store.getScheduleByWorkflowId(id);
    if (schedule !== null && latest !== null && schedule.revision_id === latest.id) {
      nextRunIso = new Date(schedule.next_run_at).toISOString().replace(".000Z", "Z");
    } else {
      const computed = computeNextRunMs(latestTrigger.spec, Date.now());
      nextRunIso = computed !== null ? new Date(computed).toISOString().replace(".000Z", "Z") : null;
    }
  }
  const origin = await webhookOrigin();

  return (
    <article>
      <p>
        <Link href="/workflows">← all workflows</Link>
      </p>
      <h1>{workflow.name}</h1>
      <p>
        <Link href={`/workflows/${workflow.id}/edit`} className="fl-page-editor-link">
          Open visual editor →
        </Link>
      </p>
      <dl className="meta-grid">
        <dt>Workflow id</dt>
        <dd className="mono">{workflow.id}</dd>
        <dt>Created</dt>
        <dd>{workflow.created_at}</dd>
        <dt>Revisions</dt>
        <dd>{revisions.length}</dd>
        <dt>Trigger (latest revision)</dt>
        <dd>{latestTrigger !== null ? latestTrigger.trigger : "no revisions yet"}</dd>
      </dl>
      <p className="muted">
        This workflow cannot be edited or deleted. To change it, deploy a new revision below —
        every run records exactly which revision executed.
      </p>

      {latestTrigger?.trigger === "webhook" ? (
        <section>
          <h2>Webhook</h2>
          <p className="muted">
            Public endpoint: send a POST to trigger the latest revision. The request body becomes
            the run input (JSON parsed; anything else wrapped as {"{raw: \"...\"}"}).
          </p>
          <p className="mono webhook-url">
            POST {origin}/api/hooks/{workflow.id}{" "}
            <CopyButton text={`${origin}/api/hooks/${workflow.id}`} label="copy" />
          </p>
          <pre>{`curl -X POST "${origin}/api/hooks/${workflow.id}" \\
  -H "content-type: application/json" \\
  -d '{"event": "push"}'`}</pre>
        </section>
      ) : null}

      {latestTrigger?.trigger === "manual" ? (
        <section>
          <h2>Run now</h2>
          <p className="muted">
            Executes the latest revision synchronously with an empty input and opens the run's
            audit trail.
          </p>
          <RunNowButton workflowId={workflow.id} />
        </section>
      ) : null}

      {latestTrigger?.trigger === "schedule" ? (
        <section>
          <h2>Schedule</h2>
          <dl className="meta-grid">
            <dt>Spec</dt>
            <dd>{latestTrigger.spec !== undefined ? describeSpec(latestTrigger.spec) : "—"}</dd>
            <dt>Next run (UTC)</dt>
            <dd>{nextRunIso ?? "no upcoming fire"}</dd>
          </dl>
          <p>
            <strong>Listening 24/7.</strong> Runs fire when the scheduler tick endpoint is hit
            (Vercel cron or any external every-minute cron pointed at{" "}
            <code>POST /api/scheduler/tick</code>).
          </p>
        </section>
      ) : null}

      {deployedRev !== undefined ? (
        <p className="notice">Revision {deployedRev} deployed.</p>
      ) : null}
      {deployError !== undefined ? <p className="error-box">{deployError}</p> : null}

      <h2>Revisions</h2>
      {revisions.length === 0 ? (
        <p className="muted">No revisions deployed yet.</p>
      ) : (
        <div className="revision-list">
          {revisions.map((revision) => (
            <Link
              key={revision.id}
              href={`/workflows/${workflow.id}?revision=${revision.id}`}
              className={selected?.id === revision.id ? "active" : ""}
            >
              rev {revision.rev}
            </Link>
          ))}
        </div>
      )}

      {selected !== null ? (
        <>
          <dl className="meta-grid">
            <dt>Revision</dt>
            <dd>
              rev {selected.rev} <span className="mono">{selected.id}</span>
            </dd>
            <dt>Deployed</dt>
            <dd>{selected.created_at}</dd>
            <dt>Note</dt>
            <dd>{selected.note ?? "—"}</dd>
          </dl>
          <h2>Definition</h2>
          <pre>{JSON.stringify(selected.definition, null, 2)}</pre>
        </>
      ) : null}

      <h2>Deploy new revision</h2>
      <p className="muted">
        The new definition is appended as the next revision; previous revisions are untouched.
        Deploying a schedule-trigger definition also re-arms the schedule from now. Prefer a
        canvas? <Link href={`/workflows/${workflow.id}/edit`}>Edit this workflow in the visual
        editor</Link> — it compiles the drawing into the same revision pipeline.
      </p>
      <form method="post" action={`/api/workflows/${workflow.id}/revisions`} className="form">
        <label htmlFor="definition">Definition (JSON)</label>
        <textarea
          id="definition"
          name="definition"
          rows={14}
          required
          spellCheck={false}
          defaultValue={JSON.stringify(
            selected?.definition ?? {
              nodes: [
                { type: "trigger", trigger: "manual" },
                { type: "transform", template: "hello {{input.name}}" },
              ],
            },
            null,
            2
          )}
        />
        <label htmlFor="note">Note (optional)</label>
        <input id="note" name="note" type="text" placeholder="what changed and why" />
        <button type="submit">Deploy new revision</button>
      </form>

      <h2>Recent runs</h2>
      {runs.length === 0 ? (
        <p className="muted">No runs yet.</p>
      ) : (
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th>Status</th>
                <th>Started</th>
                <th>Finished</th>
                <th>Run</th>
              </tr>
            </thead>
            <tbody>
              {runs.map((run) => (
                <tr key={run.id}>
                  <td>
                    <span className={run.status === "success" ? "badge badge-ok" : "badge badge-bad"}>
                      {run.status}
                    </span>
                  </td>
                  <td>{run.started_at ?? "—"}</td>
                  <td>{run.finished_at ?? "—"}</td>
                  <td>
                    <Link href={`/runs/${run.id}`}>{run.id}</Link>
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
