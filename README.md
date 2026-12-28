# flowlock

Workflow automation you can read but can't touch.

flowlock is a small workflow automation engine, inspired by tools like n8n, built around one hard rule: **workflows are immutable**. Anyone with read access can see exactly what a workflow does — every node, every URL, every condition. Nothing can be changed after creation. An edit is a new revision; every run is audited against the exact revision that produced it.

## Why immutable

In most automation tools, the workflow that ran this morning is not the workflow you see this afternoon. Someone edited it in between, and nobody can say precisely what executed or what produced a given result. flowlock closes that hole by construction:

- There are no edit or delete operations on the API. `PATCH`, `PUT` and `DELETE` on workflow, revision and run endpoints return `405` with an `immutable by design` body (contract-tested).
- Revisions live in an append-only table guarded by SQLite triggers that `RAISE(ABORT)` on any `UPDATE` or `DELETE` — enforced at the database level, not by application discipline.
- Every run row stores the `revision_id` it executed, so an audit is always: "here is the exact definition that produced this output."

## Sign in

Workflows are private to their creator. Building, deploying and inspecting them requires a session; webhook endpoints stay public so machines can call them.

1. Open `/signin` (or `POST /api/auth/register` with `{email, password}` — a valid email and a password of at least 10 characters). The **first registered user becomes the owner**, everyone after is a `member`. Registering signs you in.
2. `POST /api/auth/signin` returns the same result for unknown emails and wrong passwords (`401 {"error":"invalid email or password"}`) and rate-limits repeated attempts per client IP (in-memory, best-effort in serverless).
3. The session is a `flowlock_session` cookie: 32 random bytes, only their SHA-256 is stored, `HttpOnly`, `SameSite=Lax`, 30 days. `POST /api/auth/signout` deletes it; `GET /api/auth/me` reports `{email, role}`.

**Registration mode:** set `FLOWLOCK_REGISTRATION=closed` after creating your owner account and `POST /api/auth/register` answers `409 {"error":"registration is closed on this instance…"}`. Unset (or any other value) means open.

Workflows created before auth existed (`user_id` NULL in the database) are legacy/unowned and remain visible to any signed-in user; new workflows always belong to their creator. Users only ever see their own workflows plus those legacy rows — someone else's workflow 404s exactly like an unknown id.

## Quick start

Local dev (no env vars needed — falls back to a JSONL file store and shows a banner):

```bash
npm install
npm run dev
# open http://localhost:3000, click "sign in", create the first account
```

Build an automation at `/workflows/new`: pick a trigger, add steps, watch the JSON preview, submit — the workflow is created and revision 1 is deployed in one shot. Or do it with the API and your session cookie:

```bash
curl -X POST http://localhost:3000/api/auth/register \
  -H "content-type: application/json" \
  -d '{"email": "you@example.com", "password": "a-long-password"}' \
  -c cookies.txt

curl -X POST http://localhost:3000/api/workflows \
  -H "content-type: application/json" \
  -b cookies.txt \
  -d '{
    "name": "echo",
    "definition": {
      "trigger": {"type": "trigger", "trigger": "manual"},
      "steps": [{"type": "transform", "template": "hello {{input.name}}"}]
    }
  }'

curl -X POST http://localhost:3000/api/workflows/$WORKFLOW_ID/runs \
  -H "content-type: application/json" \
  -b cookies.txt \
  -d '{"input": {"name": "world"}}'
```

The API also accepts the canonical `{"definition": {"nodes": [...]}}` shape — both are validated identically.

### Vercel + Turso

flowlock is serverless-native (Next.js App Router, no native dependencies — Turso is accessed over its HTTP v2 pipeline API with plain `fetch`):

1. Create a database at [turso.tech](https://turso.tech), then set the environment variables in your Vercel project (see `.env.example` for the full list):

```
TURSO_DATABASE_URL=libsql://your-db-your-org.turso.io
TURSO_AUTH_TOKEN=your-turso-auth-token
FLOWLOCK_REGISTRATION=closed          # after creating your owner account
FLOWLOCK_MAX_STEPS=20                 # optional, default 20
FLOWLOCK_STEP_TIMEOUT_MS=10000        # optional, default 10000
```

2. Deploy. The schema (six tables, two append-only triggers, five indexes) is created idempotently on first request — no migration step. Databases created before auth existed are patched automatically with an `ALTER TABLE workflows ADD COLUMN user_id TEXT`.

Without the Turso variables the app falls back to a JSONL file store (`DEV_STORE_PATH`, default `data/flowlock.jsonl`) and the UI shows a fallback-storage banner. That mode is for local development only; Vercel's filesystem is read-only, so production must use Turso.

## Triggers

A definition starts with exactly one trigger node. The builder wire form is `{"trigger": {...}, "steps": [...]}`; canonically it is the first element of `nodes`.

| Trigger | Spec | How it fires |
| --- | --- | --- |
| `webhook` | — | Public `POST /api/hooks/{workflowId}` with the request body as run input. |
| `manual` | — | "Run now" button or `POST /api/workflows/{id}/runs`. |
| `schedule` | `{every: N}` or `{cron: "…"}` — exactly one | Fires when `POST /api/scheduler/tick` claims a due slot. |

**Schedule spec** (validated strictly; errors name the field and the range):

- `every` — integer minutes, `1`–`525600` (one year). Next run = last run (or creation time) + N minutes.
- `cron` — 5-field, minute-granularity, **evaluated in UTC**: minute, hour, day-of-month, month, day-of-week. Fields accept numbers, `*`, `*/n`, ranges (`a-b`), lists (`a,b,c`) and stepped ranges (`a-b/n`). Day-of-week accepts `0`–`7` (both `0` and `7` are Sunday). No names (`@hourly`, `JAN`). When both day-of-month and day-of-week are restricted, the Vixie-cron OR rule applies (the day matches if either field matches). There is no DST handling: a `30 2 * * *` cron fires at 02:30 UTC every day.

Creating a workflow with a schedule trigger (or deploying a revision whose trigger is `schedule`) atomically replaces the workflow's row in the `schedules` table — engine-internal state, **not** immutable revision data — with `next_run_at` computed from now. Deploying a webhook/manual revision deletes the row.

## 24/7 listening

The scheduler runs in tiny steps that an external clock pokes. `POST /api/scheduler/tick` claims every schedule whose `next_run_at` is due (cap: 25 per tick) and executes each claimed schedule's pinned revision synchronously. The response:

```json
{"claimed": 1, "ran": 1, "failed": 0, "results": [{"workflow_id": "…", "run_id": "…", "ok": true}]}
```

`vercel.json` declares an every-minute Vercel cron for the tick endpoint. **Vercel Hobby plans cap crons at daily**, so for free 24/7 listening point any external every-minute cron at the tick URL instead — e.g. a cron-job.org job hitting `POST https://your-app.vercel.app/api/scheduler/tick` every minute, or a GitHub Actions workflow with `schedule: [{cron: "0 6 * * *"}]`:

Vercel Hobby plans cap crons at one run per day, so the vercel.json cron is a daily fallback; the GitHub Actions scheduler heartbeat (`.github/workflows/scheduler.yml`) POSTs `/api/scheduler/tick` every 5 minutes for 24/7 granularity, and any external every-minute cron can hit the same URL for finer precision.

```yaml
on:
  schedule:
    - cron: "0 6 * * *"

Vercel Hobby plans cap crons at one run per day, so the vercel.json cron is a daily fallback; the GitHub Actions scheduler heartbeat (`.github/workflows/scheduler.yml`) POSTs `/api/scheduler/tick` every 5 minutes for 24/7 granularity, and any external every-minute cron can hit the same URL for finer precision.
jobs:
  tick:
    runs-on: ubuntu-latest
    steps:
      - run: curl -fsS -X POST https://your-app.vercel.app/api/scheduler/tick
```

**Why the open tick endpoint is safe.** Without a secret, anyone who discovers the URL can call it — and that is fine by construction: a tick can only execute schedules that were *already due* at that instant. Claims are atomic per row (`UPDATE … WHERE next_run_at <= now` with `RETURNING`, so exactly one caller wins), double-ticks are harmless (the second caller loses the claim and runs nothing), and no one can trigger a run that wasn't scheduled, access another user's workflow, or read any data. To lock it down anyway, set `FLOWLOCK_SCHEDULER_SECRET` and the endpoint requires `Authorization: Bearer <secret>`.

Note on stores: the Turso claim is a single conditional statement — production-safe across instances. The JSONL dev store guards claims with an in-process lock, which is only sound because JSONL dev mode is single-instance by design.

## Visual editor

Every workflow has a drag-and-drop canvas at `/workflows/{id}/edit` (linked from the workflows list and the workflow detail page; `/workflows/new` can also start one from scratch).

- **Palette → canvas.** Drag a card from the left palette onto the canvas (or click it) — Triggers (webhook / manual / schedule), Actions (HTTP request / transform), Logic (condition). Each card shows a live summary of its config.
- **Connect one node to the next.** Drag between handles to build the chain. Condition nodes expose two labelled source handles, `then` and `else`. Invalid connections are rejected live: triggers can't receive edges, steps can't fan out or merge (the flow is a chain, not a mesh), and a condition's `then`/`else` handle each connect to exactly one node.
- **Config drawer.** Selecting a node opens a drawer with its fields (method, URL, headers JSON, body, timeout, template, condition operands, schedule spec) and inline help. Webhook nodes show their public endpoint.
- **Deploy.** The `Deploy changes` button compiles the drawing into the next immutable revision (server-side validation runs again — the canvas cannot deploy anything the JSON path can't). Deploy refuses with a specific message when the graph is invalid (unconnected step, missing trigger, loop, unlabelled branch, bad URL/spec).
- **Run latest with badges.** `Run latest` executes the deployed revision and pins every audit step onto its canvas node — green/red badges per step, plus a bottom audit panel with timings, output previews and a link to the full run record.
- **Layout persists.** Node positions autosave (debounced `PUT /api/workflows/{id}/layout`) and are UI state only — they never touch the immutable revisions. JSON-deployed workflows decompile into a graph automatically, with ids preserved when present, so they open on the canvas too.

Node ids (`webhook_1`, `http_2`, ...) double as output aliases: a transform can reference `{{outputs.http_1.body_json.value}}` exactly like the JSON path. Both branches of a condition must contain at least one step (use a transform as a no-op).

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

- **`trigger`** — `{type: "trigger", trigger: "webhook" | "manual" | "schedule", spec?}`. Exactly one, first. `schedule` requires `spec: {every}` or `spec: {cron}` (see *Triggers* above). Webhook workflows expose `POST /api/hooks/{workflowId}`; all kinds can run via `POST /api/workflows/{id}/runs`.
- **`http.request`** — `{url, method?, headers?, body?, timeout_ms?}`. SSRF-safe: only `http`/`https`; private, loopback, link-local (incl. cloud metadata `169.254.169.254`) and unique-local ranges are blocked, with DNS resolution fail-closed; redirects are rejected; responses are capped at ~1MB. Non-2xx responses do not fail the step — branch on `outputs.N.status` with a `condition` instead.
- **`transform`** — `{template}`. Substitutes `{{dot.path}}` references from the execution context: `{{input.*}}` (run input), `{{outputs.N.*}}` (output of step N, or a node `id` alias), `{{last}}` (previous step's output). Unresolved references fail the step. `null` formats as an empty string; objects format as JSON.
- **`condition`** — `{left, op, right, then: Node[], else: Node[]}`. Ops: `eq`, `neq`, `gt`, `lt`, `contains`, `exists`. Operands are literals or `{{path}}` references. `exists` is the only op that tolerates a missing path (that is its purpose); the others fail the run on unresolved references. Only the matching branch executes; branch steps continue the same step-log index sequence.

Every step logs `{index, type, ok, ms, output_preview (≈500 chars), error?}`. The engine enforces `FLOWLOCK_MAX_STEPS` and a per-step `AbortController` timeout (`FLOWLOCK_STEP_TIMEOUT_MS`, overridable per node via `timeout_ms`).

## API reference

| Method | Path | Auth | Behavior |
| --- | --- | --- | --- |
| `POST` | `/api/auth/register` | public | `{email, password}` (password ≥ 10 chars). First user = owner, others = member. `409` email taken or registration closed (`FLOWLOCK_REGISTRATION`). Sets the session cookie. |
| `POST` | `/api/auth/signin` | public (rate-limited) | `{email, password}` → session cookie. `401` invalid credentials (same message for unknown email and wrong password). |
| `POST` | `/api/auth/signout` | public | Deletes the session, clears the cookie. Idempotent. |
| `GET` | `/api/auth/me` | session | `{email, role}` or `401`. |
| `GET` | `/api/workflows` | session | Your workflows (+ legacy unowned) with revision counts. |
| `POST` | `/api/workflows` | session | Create workflow; optional `definition` (`{nodes}` or builder `{trigger, steps}`) deploys revision 1 and arms a schedule. Body: `{name, definition?, note?}` |
| `GET` | `/api/workflows/{id}` | session | Workflow detail with all revisions (incl. definitions). |
| `GET` | `/api/workflows/{id}/revisions` | session | List revisions (ascending `rev`). |
| `POST` | `/api/workflows/{id}/revisions` | session | Deploy new revision: `{definition, note?}`. Also accepts the UI form encoding and redirects (303) back to the page. Re-arms the schedule row from the new definition. |
| `GET` | `/api/workflows/{id}/runs` | session | List runs, newest first; `?revision_id=` pins the audit to one revision. |
| `POST` | `/api/workflows/{id}/runs` | session | Execute synchronously: `{input?, revision_id?}`; defaults to latest revision. Returns the final run record with its step log. |
| `GET` | `/api/runs/{id}` | session | Run detail: status, input, parsed step log, error, timestamps. |
| `POST` | `/api/hooks/{workflowId}` | **public** | Webhook trigger: runs the latest revision with the body as input (JSON parsed; other content types wrapped as `{raw: "..."}`). `404` unknown workflow; `409` no revisions or no webhook trigger. |
| `GET` | `/api/workflows/{id}/layout` | session | Saved visual-editor canvas positions (`{layout}` or `{}`) — UI state, not revision data. |
| `PUT` | `/api/workflows/{id}/layout` | session | Replace the canvas layout: `{layout: {nodeId: {x, y}}}`. Invalid ids/positions are dropped silently; ~50KB cap. |
| `POST` | `/api/scheduler/tick` | public, optional bearer | Executes due schedules (cap 25). See *24/7 listening*. |
| any of `PATCH`/`PUT`/`DELETE` | any workflow, revision or run endpoint | — | `405` with `{"error": "immutable by design"}` and an `Allow` header. |

Errors are `{"error": message}` with `400` (invalid JSON/definition/input), `401` (`sign in required` on protected endpoints), `404` (unknown id — also for other users' workflows), `405` (immutability), `409` (conflict, e.g. email taken), `429` (sign-in throttled). Runs that fail during execution still return `201` — the failure is data (`run.status: "failed"`, `run.error`), not a transport error.

## Data model

```
workflows(id TEXT PK, name, created_at, user_id NULL)              -- NULL = legacy/unowned
revisions(id TEXT PK, workflow_id, rev INTEGER, definition TEXT JSON, note TEXT, created_at)  -- APPEND-ONLY
runs(id TEXT PK, workflow_id, revision_id, status, input TEXT JSON, steps TEXT JSON log, error, started_at, finished_at)
users(id TEXT PK, email UNIQUE, password_hash "scrypt$N$r$p$salt$hash", role 'owner'|'member', created_at INTEGER)
sessions(id TEXT PK, user_id, token_hash SHA-256, expires_at INTEGER, created_at INTEGER)
schedules(id TEXT PK, workflow_id UNIQUE, revision_id, spec TEXT JSON, next_run_at INTEGER, last_run_at INTEGER NULL, enabled INTEGER)
workflow_layouts(workflow_id PK UNIQUE, layout TEXT JSON, updated_at TEXT)  -- visual editor UI state, replaceable
```

`revisions` carries SQLite triggers that `RAISE(ABORT)` on `UPDATE`/`DELETE` (see `migrations/001_init.sql` and `src/lib/store/migrations.ts`, which a test keeps in sync). A `(workflow_id, rev)` unique index protects the append sequence. `status` is one of `queued | running | success | failed` — since runs execute synchronously, `queued` is the insertion state and the final row always lands on `success` or `failed`. The `schedules` table is engine-internal scheduling state, deliberately NOT covered by the immutability contract: rows are replaced on every deploy and rewritten on every tick claim. Passwords use scrypt (N=16384, r=8, p=1, random 16-byte salt, `timingSafeEqual` verification); session tokens are 32 random bytes and only their SHA-256 is stored.

Storage: Turso over `POST https://{dbHost}/v2/pipeline` with `Authorization: Bearer TURSO_AUTH_TOKEN` (JSON rows, plain fetch, no native deps) in production; append-only JSONL (last record wins) via `DEV_STORE_PATH` in dev. Auth and scheduling work identically on both stores.

## Development

```bash
npm test          # vitest: engine, SSRF, storage, auth, scheduler/cron, graph compiler, API contracts, migration SQL on node:sqlite
npx tsc --noEmit  # strict TypeScript, zero `any`
npm run build     # Next.js production build
```

Requires Node >= 22.13 (the migration tests use the built-in `node:sqlite`).

## Limitations and roadmap

- **Synchronous runs.** `POST .../runs` and the scheduler tick execute in-request; long workflows are bounded by the platform function timeout. A queued/async runner is on the roadmap.
- **Scheduler precision.** Runs fire on ticks, not on the exact due second: a tick every minute gives minute-level precision, and missed slots fire once on the next tick (no backlog catch-up; `every` math restarts from the claim time).
- **Cron is UTC-only**, no DST handling, no seconds/year/names — by design; the parser is deliberately minimal and strictly validated.
- **DNS rebinding TOCTOU.** The SSRF guard resolves and validates before `fetch`, which resolves again internally. Full protection would require pinning the connection to validated addresses.
- **Sign-in rate limiting is in-memory**, per process instance — best-effort in serverless. Real per-IP throttling belongs at the edge/proxy layer.
- **Registration has no email verification** — it's a plain POST; the owner controls whether registration is open at all via `FLOWLOCK_REGISTRATION`.
- **Roles are labels, not permissions yet** — owner/member is recorded (first user = owner), but every signed-in user currently has the same capabilities over their own workflows; legacy unowned workflows are visible to all signed-in users.
- **No code-node / custom JS.** By design.
- **The visual graph is a chain.** Branching is condition-only, no fan-in merges and no loops on the canvas — merge-style topologies still work through the JSON API's nested conditions but are not drawable (yet).
- **The editor deploys revisions rather than running drafts.** "Run latest" executes the deployed revision; a draft with unsaved changes must be deployed first. This keeps every run auditable against an exact immutable revision.

## License

MIT — see [LICENSE.md](LICENSE.md).
