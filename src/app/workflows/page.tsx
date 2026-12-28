import Link from "next/link";
import { getStore } from "@/lib/storage";

export const dynamic = "force-dynamic";

export default async function WorkflowsPage() {
  const store = getStore();
  await store.init();
  const workflows = await store.listWorkflows();
  const counts = await store.revisionCounts();

  return (
    <article>
      <h1>Workflows</h1>
      <p className="muted">Read-only list. Deploy changes by adding a new revision.</p>
      {workflows.length === 0 ? (
        <p>
          No workflows yet. Create one with{" "}
          <code>POST /api/workflows</code> (see the <Link href="/">quick start</Link>).
        </p>
      ) : (
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th>Name</th>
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
                  <td>{counts[workflow.id] ?? 0}</td>
                  <td>{workflow.created_at}</td>
                  <td className="mono">{workflow.id}</td>
                  <td>
                    <Link href={`/workflows/${workflow.id}`}>detail</Link>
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
