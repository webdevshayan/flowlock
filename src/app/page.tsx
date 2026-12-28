import Link from "next/link";
import { devStorePath, storageMode } from "@/lib/storage";

export const dynamic = "force-dynamic";

export default function LandingPage() {
  const mode = storageMode();
  return (
    <article>
      <h1>flowlock</h1>
      <p className="muted">Workflow automation you can read but can&apos;t touch.</p>

      <h2>What it is</h2>
      <p>
        flowlock is a small workflow automation engine, inspired by tools like n8n, built around
        one hard rule: <strong>workflows are immutable</strong>. Anyone with read access can see
        exactly what a workflow does — every node, every URL, every condition. But nothing can be
        edited after creation, not even by its owner. Changing a workflow means deploying a new
        revision; old revisions stay untouched forever, and every run is audited against the exact
        revision that produced it.
      </p>

      <h2>Why immutable</h2>
      <p>
        In most automation tools the workflow that ran this morning is not the workflow you see
        this afternoon — someone edited it in between, and nobody can say precisely what changed
        or what produced a given result. flowlock closes that hole by construction. There are no
        edit or delete operations on the API: mutation verbs return 405 with an{" "}
        <code>immutable by design</code> body, and the database itself rejects updates and deletes
        on revisions. A revision is deployed, referenced by every run it produces, and never
        rewritten.
      </p>

      <h2>Quick start</h2>
      <ol>
        <li>
          <Link href="/signin">Sign in</Link> (or create an account — the first user becomes the
          owner). Workflows are private to their creator; webhook endpoints stay public so machines
          can call them.
        </li>
        <li>
          Build an automation in the <Link href="/workflows/new">builder</Link> — pick a webhook,
          manual or schedule trigger, add steps, and deploy. Or create one via the API with your
          session cookie:
          <pre>{`curl -X POST "$BASE_URL/api/workflows" \\
  -H "content-type: application/json" \\
  -H "cookie: flowlock_session=$TOKEN" \\
  -d '{
    "name": "echo",
    "definition": {
      "nodes": [
        {"type": "trigger", "trigger": "manual"},
        {"type": "transform", "template": "hello {{input.name}}"}
      ]
    }
  }'`}</pre>
        </li>
        <li>
          Run it (newer revision by default, or pin one with <code>revision_id</code>):
          <pre>{`curl -X POST "$BASE_URL/api/workflows/$WORKFLOW_ID/runs" \\
  -H "content-type: application/json" \\
  -H "cookie: flowlock_session=$TOKEN" \\
  -d '{"input": {"name": "world"}}'`}</pre>
        </li>
        <li>
          Inspect the run: every step is logged with its type, duration, output preview and any
          error — then open <code>/runs/$RUN_ID</code> to see the audit trail, or POST a change to{" "}
          <code>/api/workflows/$WORKFLOW_ID/revisions</code> to deploy the next revision.
        </li>
      </ol>

      <h2>Storage mode</h2>
      {mode === "turso" ? (
        <p>
          <strong>Turso</strong> storage is active. Workflows, revisions and runs are persisted to
          your Turso database over its HTTP API (no native dependencies), with triggers keeping the
          revisions table append-only at the database level.
        </p>
      ) : (
        <p>
          <strong>Fallback storage is active</strong>: data is kept in a local JSONL file at{" "}
          <code>{devStorePath()}</code>. This is a development convenience — set{" "}
          <code>TURSO_DATABASE_URL</code> and <code>TURSO_AUTH_TOKEN</code> to switch to Turso.
        </p>
      )}

      <h2>Browse</h2>
      <p>
        <Link href="/workflows">View workflows</Link> — yours only, read-only. There are no edit or
        delete controls anywhere in this UI, on purpose.
      </p>
    </article>
  );
}
