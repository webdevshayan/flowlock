import Link from "next/link";
import { notFound } from "next/navigation";
import { getStore } from "@/lib/storage";
import { requireUserPage } from "@/lib/session-server";

export const dynamic = "force-dynamic";

interface PageProps {
  params: Promise<{ id: string }>;
}

export default async function RunDetailPage({ params }: PageProps) {
  const { id } = await params;
  const user = await requireUserPage(`/runs/${id}`);
  const store = getStore();
  await store.init();

  const run = await store.getRun(id);
  if (run === null) notFound();
  // Visibility follows the run's workflow: own or legacy/unowned only.
  const workflow = await store.getWorkflow(run.workflow_id);
  if (workflow === null || (workflow.user_id !== null && workflow.user_id !== user.userId)) notFound();

  return (
    <article>
      <p>
        <Link href={`/workflows/${run.workflow_id}`}>← workflow</Link>
      </p>
      <h1>
        Run <span className={run.status === "success" ? "badge badge-ok" : "badge badge-bad"}>{run.status}</span>
      </h1>
      <dl className="meta-grid">
        <dt>Run id</dt>
        <dd className="mono">{run.id}</dd>
        <dt>Workflow</dt>
        <dd className="mono">
          <Link href={`/workflows/${run.workflow_id}`}>{run.workflow_id}</Link>
        </dd>
        <dt>Revision</dt>
        <dd className="mono">
          <Link href={`/workflows/${run.workflow_id}?revision=${run.revision_id}`}>
            {run.revision_id}
          </Link>{" "}
          (this run is audited against this exact revision)
        </dd>
        <dt>Started</dt>
        <dd>{run.started_at ?? "—"}</dd>
        <dt>Finished</dt>
        <dd>{run.finished_at ?? "—"}</dd>
      </dl>

      {run.error !== null ? (
        <>
          <h2>Error</h2>
          <div className="error-box">{run.error}</div>
        </>
      ) : null}

      <h2>Step log</h2>
      {run.steps.length === 0 ? (
        <p className="muted">No steps were executed.</p>
      ) : (
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th>#</th>
                <th>Type</th>
                <th>Ok</th>
                <th>ms</th>
                <th>Output preview</th>
                <th>Error</th>
              </tr>
            </thead>
            <tbody>
              {run.steps.map((step) => (
                <tr key={step.index}>
                  <td>{step.index}</td>
                  <td className="mono">{step.type}</td>
                  <td>{step.ok ? "yes" : "no"}</td>
                  <td>{step.ms}</td>
                  <td className="wrap">
                    <pre>{step.output_preview === "" ? "—" : step.output_preview}</pre>
                  </td>
                  <td className="wrap">{step.error ?? "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <h2>Input</h2>
      <pre>{JSON.stringify(run.input, null, 2)}</pre>
    </article>
  );
}
