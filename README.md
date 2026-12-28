# flowlock

Workflow automation you can read but can't touch.

flowlock is a small workflow automation engine, inspired by tools like n8n, built around one hard rule: **workflows are immutable**. Anyone with read access can see exactly what a workflow does — every node, every URL, every condition. Nothing can be changed after creation. An edit is a new revision; every run is audited against the exact revision that produced it.

## Why immutable

In most automation tools, the workflow that ran this morning is not the workflow you see this afternoon. Someone edited it in between, and nobody can say precisely what executed or what produced a given result. flowlock closes that hole by construction:

- There are no edit or delete operations on the API. `PATCH`, `PUT` and `DELETE` on workflow, revision and run endpoints return `405` with an `immutable by design` body (contract-tested).
- Revisions live in an append-only table guarded by SQLite triggers that `RAISE(ABORT)` on any `UPDATE` or `DELETE` — enforced at the database level, not by application discipline.
- Every run row stores the `revision_id` it executed, so an audit is always: "here is the exact definition that produced this output."

## What v0.1 is (and the n8n note)

v0.1 is deliberately small: 4 node types (`trigger`, `http.request`, `transform`, `condition`), a JSON definition format, and a read-only UI. There is no drag-and-drop editor yet.

On n8n: it is a good tool, but its [Sustainable Use License](https://docs.n8n.io/sustainable-use-license/) makes clone-for-hosting legally messy — you may not offer a hosted n8n-like service built on its code. flowlock is a small from-scratch alternative under MIT: you can read every line, fork it, host it, and embed it without license anxiety. It is not trying to out-feature n8n; it is trying to be the workflow engine whose behavior you can fully audit.

## Quick start

Local dev (no env vars needed — falls back to a JSONL file store and shows a banner):

```bash
npm install
npm run dev
# open http://localhost:3000
```

Create a workflow and run it:

```bash
curl -X POST http://localhost:3000/api/workflows \
  -H "content-type: application/json" \
  -d '{
    "name": "echo",
    "definition": {
      "nodes": [
        {"type": "trigger", "trigger": "manual"},
        {"type": "transform", "template": "hello {{input.name}}"}
      ]
    }
  }'

curl -X POST http://localhost:3000/api/workflows/$WORKFLOW_ID/runs \
  -H "content-type: application/json" \
  -d '{"input": {"name": "world"}}'
```

### Vercel + Turso

flowlock is serverless-native (Next.js App Router, no native dependencies — Turso is accessed over its HTTP v2 pipeline API with plain `fetch`):

1. Create a database at [turso.tech](https://turso.tech), then set the environment variables in your Vercel project:

```
TURSO_DATABASE_URL=libsql://your-db-your-org.turso.io
TURSO_AUTH_TOKEN=your-turso-auth-token
FLOWLOCK_MAX_STEPS=20          # optional, default 20
FLOWLOCK_STEP_TIMEOUT_MS=10000 # optional, default 10000
```

2. Deploy. The schema (three tables, two append-only triggers, two indexes) is created idempotently on first request — no migration step.

Without the Turso variables the app falls back to a JSONL file store (`DEV_STORE_PATH`, default `data/flowlock.jsonl`) and the UI shows a fallback-storage banner. That mode is for local development only; Vercel's filesystem is read-only, so production must use Turso.

## Node types

A definition is a JSON object with a `nodes` array. The first node must be the single `trigger`.

```json
{
  "nodes": [
    {"type": "trigger", "trigger": "webhook"},
    {"type": "http.request", "url": "https://api.example.com/data", "method": "GET",
     "headers": {"Accept": "application/json"}, "timeout_ms": 5000},
    {"type": "condition", "left": "{{outputs.0.status}}", "op": "eq", "right": 200,
     "then": [{"type": "transform", "template": "got {{outputs.0.body_json.value}}"}],
     "else": [{"type": "transform", "template": "request failed"}]}
  ]
}
```

- **`trigger`** — `{type: "trigger", trigger: "webhook" | "manual"}`. Exactly one, first. `webhook` exposes `POST /api/hooks/{workflowId}`; both can run via `POST /api/workflows/{id}/runs`.
- **`http.request`** — `{url, method?, headers?, body?, timeout_ms?}`. SSRF-safe: only `http`/`https`; private, loopback, link-local (incl. cloud metadata `169.254.169.254`) and unique-local ranges are blocked, with DNS resolution fail-closed; redirects are rejected; responses are capped at ~1MB. Non-2xx responses do not fail the step — branch on `outputs.N.status` with a `condition` instead.
- **`transform`** — `{template}`. Substitutes `{{dot.path}}` references from the execution context: `{{input.*}}` (run input), `{{outputs.N.*}}` (output of step N, or a node `id` alias), `{{last}}` (previous step's output). Unresolved references fail the step. `null` formats as an empty string; objects format as JSON.
- **`condition`** — `{left, op, right, then: Node[], else: Node[]}`. Ops: `eq`, `neq`, `gt`, `lt`, `contains`, `exists`. Operands are literals or `{{path}}` references. `exists` is the only op that tolerates a missing path (that is its purpose); the others fail the run on unresolved references. Only the matching branch executes; branch steps continue the same step-log index sequence.

Every step logs `{index, type, ok, ms, output_preview (≈500 chars), error?}`. The engine enforces `FLOWLOCK_MAX_STEPS` and a per-step `AbortController` timeout (`FLOWLOCK_STEP_TIMEOUT_MS`, overridable per node via `timeout_ms`).

## API reference

| Method | Path | Behavior |
| --- | --- | --- |
| `GET` | `/api/workflows` | List workflows with revision counts |
| `POST` | `/api/workflows` | Create workflow; optional `definition` deploys revision 1. Body: `{name, definition?, note?}` |
| `GET` | `/api/workflows/{id}` | Workflow detail with all revisions (incl. definitions) |
| `GET` | `/api/workflows/{id}/revisions` | List revisions (ascending `rev`) |
| `POST` | `/api/workflows/{id}/revisions` | Deploy new revision: `{definition, note?}`. Also accepts the UI form encoding and redirects (303) back to the page |
| `GET` | `/api/workflows/{id}/runs` | List runs, newest first; `?revision_id=` pins the audit to one revision |
| `POST` | `/api/workflows/{id}/runs` | Execute synchronously: `{input?, revision_id?}`; defaults to latest revision. Returns the final run record with its step log |
| `GET` | `/api/runs/{id}` | Run detail: status, input, parsed step log, error, timestamps |
| `POST` | `/api/hooks/{workflowId}` | Webhook trigger: runs the latest revision with the body as input (JSON parsed; other content types wrapped as `{raw: "..."}`). `404` unknown workflow; `409` no revisions or no webhook trigger |
| any of `PATCH`/`PUT`/`DELETE` | any workflow, revision or run endpoint | `405` with `{"error": "immutable by design"}` and an `Allow` header |

Errors are `{"error": message}` with `400` (invalid JSON/definition/input), `404` (unknown id), `405` (immutability), `409` (conflict). Runs that fail during execution still return `201` — the failure is data (`run.status: "failed"`, `run.error`), not a transport error.

## Data model

```
workflows(id TEXT PK, name, created_at)
revisions(id TEXT PK, workflow_id, rev INTEGER, definition TEXT JSON, note TEXT, created_at)  -- APPEND-ONLY
runs(id TEXT PK, workflow_id, revision_id, status, input TEXT JSON, steps TEXT JSON log, error, started_at, finished_at)
```

`revisions` carries SQLite triggers that `RAISE(ABORT)` on `UPDATE`/`DELETE` (see `migrations/001_init.sql` and `src/lib/store/migrations.ts`, which a test keeps in sync). A `(workflow_id, rev)` unique index protects the append sequence. `status` is one of `queued | running | success | failed` — since runs execute synchronously, `queued` is the insertion state and the final row always lands on `success` or `failed`.

Storage: Turso over `POST https://{dbHost}/v2/pipeline` with `Authorization: Bearer TURSO_AUTH_TOKEN` (JSON rows, plain fetch, no native deps) in production; append-only JSONL (last record wins) via `DEV_STORE_PATH` in dev.

## Development

```bash
npm test          # vitest: engine, SSRF, storage, API contracts, migration SQL on node:sqlite
npx tsc --noEmit  # strict TypeScript, zero `any`
npm run build     # Next.js production build
```

Requires Node >= 22.13 (the migration tests use the built-in `node:sqlite`).

## Limitations and roadmap

- **No drag-and-drop editor.** Definitions are JSON, deployed by hand or via the API. A minimal builder is the next big piece.
- **Synchronous runs.** `POST .../runs` executes in-request; long workflows are bounded by the platform function timeout. A queued/async runner is on the roadmap.
- **No loops, retries, parallelism, cron triggers, or secrets management.** The node set is intentionally tiny.
- **DNS rebinding TOCTOU.** The SSRF guard resolves and validates before `fetch`, which resolves again internally. Full protection would require pinning the connection to validated addresses.
- **No authentication/authorization yet.** Deploying a revision currently trusts whoever can reach the API; add auth before exposing it publicly.
- **No code-node / custom JS.** By design for v0.1.
- **condition `eq`/`contains` on objects** compare via stable JSON serialization (key-order sensitive).

## License

MIT — see [LICENSE.md](LICENSE.md).
