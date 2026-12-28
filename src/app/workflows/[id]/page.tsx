import Link from "next/link";
import { notFound } from "next/navigation";
import { getStore } from "@/lib/storage";
import type { RevisionRecord } from "@/lib/store/types";

export const dynamic = "force-dynamic";

interface PageProps {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

function firstParam(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export default async function WorkflowDetailPage({ params, searchParams }: PageProps) {
  const { id } = await params;
  const search = await searchParams;
  const store = getStore();
  await store.init();

  const workflow = await store.getWorkflow(id);
  if (workflow === null) notFound();

  const revisions = await store.listRevisions(id);
  const requestedRevision = firstParam(search["revision"]);
  const selected: RevisionRecord | null =
    (requestedRevision !== undefined
      ? (revisions.find((revision) => revision.id === requestedRevision) ?? null)
      : null) ?? (revisions.length > 0 ? (revisions[revisions.length - 1] ?? null) : null);

  const deployedRev = firstParam(search["deployed"]);
  const deployError = firstParam(search["error"]);
  const runs = (await store.listRuns(id)).slice(0, 10);

  return (
    <article>
      <p>
        <Link href="/workflows">← all workflows</Link>
      </p>
      <h1>
        {workflow.name} <span className="badge">immutable</span>
      </h1>
      <dl className="meta-grid">
        <dt>Workflow id</dt>
        <dd className="mono">{workflow.id}</dd>
        <dt>Created</dt>
        <dd>{workflow.created_at}</dd>
        <dt>Revisions</dt>
        <dd>{revisions.length}</dd>
        <dt>Webhook</dt>
        <dd className="mono">POST /api/hooks/{workflow.id}</dd>
      </dl>
      <p className="muted">
        This workflow cannot be edited or deleted. To change it, deploy a new revision below —
        every run records exactly which revision executed.
      </p>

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
