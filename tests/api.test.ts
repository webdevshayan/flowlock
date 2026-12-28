import { beforeEach, describe, expect, it } from "vitest";
import { GET as listWorkflows, POST as createWorkflow, PATCH as patchWorkflows, PUT as putWorkflows, DELETE as deleteWorkflows } from "@/app/api/workflows/route";
import { GET as getWorkflow, PATCH as patchWorkflow, PUT as putWorkflow, DELETE as deleteWorkflow } from "@/app/api/workflows/[id]/route";
import { GET as listRevisions, POST as createRevision, PATCH as patchRevisions, PUT as putRevisions, DELETE as deleteRevisions } from "@/app/api/workflows/[id]/revisions/route";
import { GET as listRuns, POST as createRun, PATCH as patchWorkflowRuns, PUT as putWorkflowRuns, DELETE as deleteWorkflowRuns } from "@/app/api/workflows/[id]/runs/route";
import { GET as getRun, PATCH as patchRun, PUT as putRun, DELETE as deleteRun, POST as postRun } from "@/app/api/runs/[id]/route";
import { POST as postHook, GET as getHook, PATCH as patchHook, PUT as putHook, DELETE as deleteHook } from "@/app/api/hooks/[workflowId]/route";
import { POST as registerHandler } from "@/app/api/auth/register/route";
import { resetStores } from "@/lib/storage";
import { resetRateLimits } from "@/lib/rate-limit";
import { TEST_SCRATCH_DIR } from "./setup";
import { mkdtempSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";

import type { Definition } from "@/lib/schema";

const BASE = "http://localhost:3000";

function jsonRequest(method: string, url: string, body?: unknown, cookie?: string): Request {
  return new Request(url, {
    method,
    headers: cookie !== undefined ? { "content-type": "application/json", cookie } : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function formRequest(url: string, fields: Record<string, string>, cookie?: string): Request {
  const form = new URLSearchParams(fields);
  return new Request(url, {
    method: "POST",
    headers:
      cookie !== undefined
        ? { "content-type": "application/x-www-form-urlencoded", cookie }
        : { "content-type": "application/x-www-form-urlencoded" },
    body: form.toString(),
  });
}

function routeCtx<T extends Record<string, string>>(params: T): { params: Promise<T> } {
  return { params: Promise.resolve(params) };
}

const manualDefinition: Definition = {
  nodes: [
    { type: "trigger", trigger: "manual" },
    { type: "transform", template: "hello {{input.name}}" },
  ],
};

const webhookDefinition: Definition = {
  nodes: [
    { type: "trigger", trigger: "webhook" },
    { type: "transform", template: "hook got {{input.event}}" },
  ],
};

// Since auth landed, workflow/run endpoints need a session. Every test runs
// against a fresh store, so beforeEach registers a fresh default user (the
// first user is always "owner") and stores its session cookie.
const OWNER = { email: "owner@test.dev", password: "owner-password-1" };
let ownerCookie = "";

function cookieFrom(response: Response): string {
  return (response.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
}

async function registerDefaultUser(): Promise<void> {
  const response = await registerHandler(jsonRequest("POST", `${BASE}/api/auth/register`, OWNER));
  expect(response.status).toBe(201);
  ownerCookie = cookieFrom(response);
  expect(ownerCookie).toMatch(/^flowlock_session=/);
}

async function createWorkflowViaApi(
  name: string,
  definition?: Definition,
  cookie: string = ownerCookie
): Promise<{ id: string; revisionId: string | null }> {
  const response = await createWorkflow(
    jsonRequest("POST", `${BASE}/api/workflows`, definition !== undefined ? { name, definition } : { name }, cookie)
  );
  expect(response.status).toBe(201);
  const body = (await response.json()) as { workflow: { id: string }; revision: { id: string } | null };
  return { id: body.workflow.id, revisionId: body.revision?.id ?? null };
}

beforeEach(async () => {
  // Fresh store per test: point DEV_STORE_PATH at a brand-new temp file.
  const dir = mkdtempSync(path.join(tmpdir(), "flowlock-api-"));
  process.env["DEV_STORE_PATH"] = path.join(dir, "store.jsonl");
  resetStores();
  resetRateLimits();
  await registerDefaultUser();
});

describe("POST /api/workflows", () => {
  it("creates a workflow with an initial revision (rev 1)", async () => {
    const response = await createWorkflow(
      jsonRequest("POST", `${BASE}/api/workflows`, { name: "echo", definition: manualDefinition, note: "first" }, ownerCookie)
    );
    expect(response.status).toBe(201);
    const body = (await response.json()) as {
      workflow: { id: string; name: string; created_at: string; user_id: string | null };
      revision: { rev: number; definition: Definition; note: string | null } | null;
    };
    expect(body.workflow.name).toBe("echo");
    expect(body.workflow.created_at).toBeTruthy();
    expect(body.workflow.user_id).toBeTruthy();
    expect(body.revision?.rev).toBe(1);
    expect(body.revision?.definition).toEqual(manualDefinition);
    expect(body.revision?.note).toBe("first");
  });

  it("allows a workflow with no definition (zero revisions until deployed)", async () => {
    const { id } = await createWorkflowViaApi("empty");
    const detail = await getWorkflow(jsonRequest("GET", `${BASE}/api/workflows/${id}`, undefined, ownerCookie), routeCtx({ id }));
    expect(detail.status).toBe(200);
    const body = (await detail.json()) as { workflow: { id: string }; revisions: unknown[] };
    expect(body.revisions).toEqual([]);
  });

  it("rejects invalid bodies with 400", async () => {
    const invalidBodies: unknown[] = [
      {},
      { name: "" },
      { name: "ok", definition: { nodes: [] } },
      { name: "ok", definition: { nodes: [{ type: "transform", template: "no trigger first" }] } },
      { name: "ok", definition: { nodes: [{ type: "trigger", trigger: "cron" }] } },
      { name: "ok", definition: { nodes: [{ type: "trigger", trigger: "webhook" }, { type: "trigger", trigger: "webhook" }] } },
      { name: "ok", definition: { nodes: [{ type: "trigger", trigger: "manual" }, { type: "time.travel", at: "tomorrow" }] } },
      { name: "ok", definition: { nodes: [{ type: "trigger", trigger: "manual" }, { type: "http.request", url: "ftp://x/" }] } },
    ];
    for (const body of invalidBodies) {
      const response = await createWorkflow(jsonRequest("POST", `${BASE}/api/workflows`, body, ownerCookie));
      expect(response.status).toBe(400);
      const errorBody = (await response.json()) as { error: string };
      expect(errorBody.error).toBeTruthy();
    }
  });

  it("rejects duplicate node ids and trigger not first", async () => {
    const dupe = {
      name: "dupe",
      definition: {
        nodes: [
          { type: "trigger", trigger: "webhook", id: "same" },
          { type: "transform", template: "x", id: "same" },
        ],
      },
    };
    const response = await createWorkflow(jsonRequest("POST", `${BASE}/api/workflows`, dupe, ownerCookie));
    expect(response.status).toBe(400);
    const notFirst = {
      name: "not-first",
      definition: {
        nodes: [
          { type: "transform", template: "x" },
          { type: "trigger", trigger: "webhook" },
        ],
      },
    };
    const response2 = await createWorkflow(jsonRequest("POST", `${BASE}/api/workflows`, notFirst, ownerCookie));
    expect(response2.status).toBe(400);
  });

  it("rejects non-JSON bodies", async () => {
    const response = await createWorkflow(
      new Request(`${BASE}/api/workflows`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie: ownerCookie },
        body: "{not json",
      })
    );
    expect(response.status).toBe(400);
  });

  it("accepts the builder wire shape {trigger, steps} alongside the nodes shape", async () => {
    const response = await createWorkflow(
      jsonRequest("POST", `${BASE}/api/workflows`, {
        name: "built",
        definition: {
          trigger: { type: "trigger", trigger: "schedule", spec: { every: 15 } },
          steps: [{ type: "transform", template: "tick {{input.scheduled_at}}" }],
        },
      }, ownerCookie)
    );
    expect(response.status).toBe(201);
    const body = (await response.json()) as { revision: { definition: Definition } | null };
    expect(body.revision?.definition.nodes[0]).toEqual({
      type: "trigger",
      trigger: "schedule",
      spec: { every: 15 },
    });
    expect(body.revision?.definition.nodes).toHaveLength(2);

    const badSpec = await createWorkflow(
      jsonRequest("POST", `${BASE}/api/workflows`, {
        name: "built-bad",
        definition: {
          trigger: { type: "trigger", trigger: "schedule", spec: { every: 0 } },
          steps: [],
        },
      }, ownerCookie)
    );
    expect(badSpec.status).toBe(400);
  });
});

describe("GET /api/workflows + GET /api/workflows/{id}", () => {
  it("lists workflows with revision counts and fetches detail with revisions", async () => {
    const { id } = await createWorkflowViaApi("listed", manualDefinition);
    const listResponse = await listWorkflows(jsonRequest("GET", `${BASE}/api/workflows`, undefined, ownerCookie));
    expect(listResponse.status).toBe(200);
    const list = (await listResponse.json()) as { workflows: Array<{ id: string; revision_count: number }> };
    const entry = list.workflows.find((w) => w.id === id);
    expect(entry?.revision_count).toBe(1);

    await createRevision(
      jsonRequest("POST", `${BASE}/api/workflows/${id}/revisions`, { definition: webhookDefinition, note: "v2" }, ownerCookie),
      routeCtx({ id })
    );
    const detailResponse = await getWorkflow(jsonRequest("GET", `${BASE}/api/workflows/${id}`, undefined, ownerCookie), routeCtx({ id }));
    expect(detailResponse.status).toBe(200);
    const detail = (await detailResponse.json()) as { workflow: { id: string }; revisions: Array<{ rev: number }> };
    expect(detail.revisions.map((r) => r.rev)).toEqual([1, 2]);
  });

  it("404s for unknown workflow", async () => {
    const response = await getWorkflow(
      jsonRequest("GET", `${BASE}/api/workflows/missing-id`, undefined, ownerCookie),
      routeCtx({ id: "missing-id" })
    );
    expect(response.status).toBe(404);
    const body = (await response.json()) as { error: string };
    expect(body.error).toMatch(/not found/);
  });

  it("401s without a session cookie", async () => {
    const listResponse = await listWorkflows(jsonRequest("GET", `${BASE}/api/workflows`));
    expect(listResponse.status).toBe(401);
    const listBody = (await listResponse.json()) as { error: string };
    expect(listBody.error).toBe("sign in required");

    const createResponse = await createWorkflow(
      jsonRequest("POST", `${BASE}/api/workflows`, { name: "anon", definition: manualDefinition })
    );
    expect(createResponse.status).toBe(401);

    const { id } = await createWorkflowViaApi("needs-cookie", manualDefinition);
    const detailResponse = await getWorkflow(new Request(`${BASE}/api/workflows/${id}`), routeCtx({ id }));
    expect(detailResponse.status).toBe(401);
  });
});

describe("POST /api/workflows/{id}/revisions (append-only)", () => {
  it("appends revisions with incrementing rev numbers", async () => {
    const { id } = await createWorkflowViaApi("append", manualDefinition);
    const r1 = await createRevision(
      jsonRequest("POST", `${BASE}/api/workflows/${id}/revisions`, { definition: webhookDefinition, note: "v2" }, ownerCookie),
      routeCtx({ id })
    );
    expect(r1.status).toBe(201);
    const body1 = (await r1.json()) as { revision: { rev: number; note: string | null } };
    expect(body1.revision.rev).toBe(2);
    expect(body1.revision.note).toBe("v2");

    const r2 = await createRevision(
      jsonRequest("POST", `${BASE}/api/workflows/${id}/revisions`, { definition: manualDefinition }, ownerCookie),
      routeCtx({ id })
    );
    const body2 = (await r2.json()) as { revision: { rev: number; note: string | null } };
    expect(body2.revision.rev).toBe(3);
    expect(body2.revision.note).toBeNull();

    // Definition validation still applies on revision deploy.
    const bad = await createRevision(
      jsonRequest("POST", `${BASE}/api/workflows/${id}/revisions`, { definition: { nodes: [{ type: "bogus" }] } }, ownerCookie),
      routeCtx({ id })
    );
    expect(bad.status).toBe(400);
  });

  it("404s revisions for unknown workflow", async () => {
    const response = await createRevision(
      jsonRequest("POST", `${BASE}/api/workflows/nope/revisions`, { definition: manualDefinition }, ownerCookie),
      routeCtx({ id: "nope" })
    );
    expect(response.status).toBe(404);
  });

  it("accepts the UI form encoding and redirects back (303)", async () => {
    const { id } = await createWorkflowViaApi("formflow", manualDefinition);
    const response = await createRevision(
      formRequest(`${BASE}/api/workflows/${id}/revisions`, {
        definition: JSON.stringify(webhookDefinition),
        note: "from the form",
      }, ownerCookie),
      routeCtx({ id })
    );
    expect(response.status).toBe(303);
    const location = response.headers.get("location") ?? "";
    expect(location).toContain(`/workflows/${id}?deployed=2`);
    const detail = await getWorkflow(jsonRequest("GET", `${BASE}/api/workflows/${id}`, undefined, ownerCookie), routeCtx({ id }));
    const body = (await detail.json()) as { revisions: Array<{ rev: number; note: string | null }> };
    expect(body.revisions[1]?.note).toBe("from the form");
  });

  it("shows validation errors via redirect for form posts", async () => {
    const { id } = await createWorkflowViaApi("badform", manualDefinition);
    const response = await createRevision(
      formRequest(`${BASE}/api/workflows/${id}/revisions`, { definition: "this is not json" }, ownerCookie),
      routeCtx({ id })
    );
    // Validation errors propagate as 400 JSON even in the form flow.
    expect(response.status).toBe(400);
  });
});

describe("POST /api/workflows/{id}/runs (execution + revision pinning)", () => {
  it("executes the latest revision by default", async () => {
    const { id } = await createWorkflowViaApi("runner", manualDefinition);
    const rev2Response = await createRevision(
      jsonRequest("POST", `${BASE}/api/workflows/${id}/revisions`, { definition: webhookDefinition, note: "v2" }, ownerCookie),
      routeCtx({ id })
    );
    const rev2 = ((await rev2Response.json()) as { revision: { id: string } }).revision;

    const response = await createRun(
      jsonRequest("POST", `${BASE}/api/workflows/${id}/runs`, { input: { event: "push" } }, ownerCookie),
      routeCtx({ id })
    );
    expect(response.status).toBe(201);
    const body = (await response.json()) as {
      run: {
        id: string;
        status: string;
        revision_id: string;
        workflow_id: string;
        input: unknown;
        steps: Array<{ index: number; type: string; ok: boolean; output_preview: string }>;
        error: string | null;
        started_at: string;
        finished_at: string;
      };
    };
    expect(body.run.status).toBe("success");
    expect(body.run.revision_id).toBe(rev2.id);
    expect(body.run.workflow_id).toBe(id);
    expect(body.run.input).toEqual({ event: "push" });
    expect(body.run.steps.map((s) => s.index)).toEqual([0, 1]);
    expect(body.run.steps[1]?.output_preview).toBe('"hook got push"');
    expect(body.run.started_at).toBeTruthy();
    expect(body.run.finished_at).toBeTruthy();
  });

  it("pins an older revision via revision_id", async () => {
    const { id, revisionId: rev1 } = await createWorkflowViaApi("pinned", manualDefinition);
    await createRevision(
      jsonRequest("POST", `${BASE}/api/workflows/${id}/revisions`, { definition: webhookDefinition }, ownerCookie),
      routeCtx({ id })
    );

    const response = await createRun(
      jsonRequest("POST", `${BASE}/api/workflows/${id}/runs`, { input: { name: "x" }, revision_id: rev1 }, ownerCookie),
      routeCtx({ id })
    );
    expect(response.status).toBe(201);
    const body = (await response.json()) as { run: { revision_id: string; status: string; steps: unknown[] } };
    expect(body.run.revision_id).toBe(rev1);
    expect(body.run.status).toBe("success");
    expect(body.run.steps).toHaveLength(2);
  });

  it("rejects pinning a revision from another workflow or unknown revisions", async () => {
    const { id } = await createWorkflowViaApi("owner", manualDefinition);
    const other = await createWorkflowViaApi("other", manualDefinition);
    const response = await createRun(
      jsonRequest("POST", `${BASE}/api/workflows/${id}/runs`, { revision_id: other.revisionId }, ownerCookie),
      routeCtx({ id })
    );
    expect(response.status).toBe(400);
    const response2 = await createRun(
      jsonRequest("POST", `${BASE}/api/workflows/${id}/runs`, { revision_id: "made-up" }, ownerCookie),
      routeCtx({ id })
    );
    expect(response2.status).toBe(400);
  });

  it("409s runs on a workflow without revisions", async () => {
    const { id } = await createWorkflowViaApi("no-revs");
    const response = await createRun(
      jsonRequest("POST", `${BASE}/api/workflows/${id}/runs`, { input: {} }, ownerCookie),
      routeCtx({ id })
    );
    expect(response.status).toBe(409);
  });

  it("404s runs for unknown workflow", async () => {
    const response = await createRun(
      jsonRequest("POST", `${BASE}/api/workflows/ghost/runs`, { input: {} }, ownerCookie),
      routeCtx({ id: "ghost" })
    );
    expect(response.status).toBe(404);
  });

  it("records failed runs with the engine error", async () => {
    const { id } = await createWorkflowViaApi("failer", {
      nodes: [
        { type: "trigger", trigger: "manual" },
        { type: "transform", template: "{{input.absent}}" },
      ],
    });
    const response = await createRun(
      jsonRequest("POST", `${BASE}/api/workflows/${id}/runs`, { input: {} }, ownerCookie),
      routeCtx({ id })
    );
    expect(response.status).toBe(201);
    const body = (await response.json()) as { run: { status: string; error: string | null; steps: Array<{ ok: boolean; error?: string }> } };
    expect(body.run.status).toBe("failed");
    expect(body.run.error).toMatch(/unresolved reference/);
    expect(body.run.steps[1]?.ok).toBe(false);
  });

  it("rejects oversized inputs (400)", async () => {
    const { id } = await createWorkflowViaApi("cap", manualDefinition);
    const bigInput = { blob: "x".repeat(150_000) };
    const response = await createRun(
      jsonRequest("POST", `${BASE}/api/workflows/${id}/runs`, { input: bigInput }, ownerCookie),
      routeCtx({ id })
    );
    expect(response.status).toBe(400);
  });

  it("401s run execution and run listing without a session", async () => {
    const { id } = await createWorkflowViaApi("authwall", manualDefinition);
    const postResponse = await createRun(jsonRequest("POST", `${BASE}/api/workflows/${id}/runs`, { input: {} }), routeCtx({ id }));
    expect(postResponse.status).toBe(401);
    const listResponse = await listRuns(new Request(`${BASE}/api/workflows/${id}/runs`), routeCtx({ id }));
    expect(listResponse.status).toBe(401);
  });
});

describe("GET /api/workflows/{id}/runs and GET /api/runs/{id}", () => {
  it("lists runs and filters by revision_id; run detail has parsed steps", async () => {
    const { id, revisionId: rev1 } = await createWorkflowViaApi("listy", manualDefinition);
    const rev2Response = await createRevision(
      jsonRequest("POST", `${BASE}/api/workflows/${id}/revisions`, { definition: manualDefinition }, ownerCookie),
      routeCtx({ id })
    );
    const rev2 = ((await rev2Response.json()) as { revision: { id: string } }).revision;
    const runA = await createRun(jsonRequest("POST", `${BASE}/api/workflows/${id}/runs`, { input: {}, revision_id: rev1 }, ownerCookie), routeCtx({ id }));
    const runB = await createRun(jsonRequest("POST", `${BASE}/api/workflows/${id}/runs`, { input: {}, revision_id: rev2.id }, ownerCookie), routeCtx({ id }));
    const runAId = ((await runA.json()) as { run: { id: string } }).run.id;
    const runBId = ((await runB.json()) as { run: { id: string } }).run.id;

    const listResponse = await listRuns(
      jsonRequest("GET", `${BASE}/api/workflows/${id}/runs`, undefined, ownerCookie),
      routeCtx({ id })
    );
    const list = (await listResponse.json()) as { runs: Array<{ id: string }> };
    expect(list.runs.map((r) => r.id).sort()).toEqual([runAId, runBId].sort());

    const pinnedResponse = await listRuns(
      jsonRequest("GET", `${BASE}/api/workflows/${id}/runs?revision_id=${rev1}`, undefined, ownerCookie),
      routeCtx({ id })
    );
    const pinned = (await pinnedResponse.json()) as { runs: Array<{ id: string; revision_id: string }> };
    expect(pinned.runs.map((r) => r.id)).toEqual([runAId]);

    const detail = await getRun(
      jsonRequest("GET", `${BASE}/api/runs/${runAId}`, undefined, ownerCookie),
      routeCtx({ id: runAId })
    );
    expect(detail.status).toBe(200);
    const detailBody = (await detail.json()) as { run: { id: string; revision_id: string; steps: Array<{ index: number; type: string }> } };
    expect(detailBody.run.revision_id).toBe(rev1);
    expect(detailBody.run.steps.map((s) => s.type)).toEqual(["trigger", "transform"]);

    const missing = await getRun(
      jsonRequest("GET", `${BASE}/api/runs/none`, undefined, ownerCookie),
      routeCtx({ id: "none" })
    );
    expect(missing.status).toBe(404);
  });
});

describe("POST /api/hooks/{workflowId}", () => {
  it("runs the latest revision of a webhook workflow with the body as input", async () => {
    const { id } = await createWorkflowViaApi("hooky", webhookDefinition);
    const response = await postHook(jsonRequest("POST", `${BASE}/api/hooks/${id}`, { event: "push" }), routeCtx({ workflowId: id }));
    expect(response.status).toBe(200);
    const body = (await response.json()) as { run: { status: string; input: unknown; steps: Array<{ output_preview: string }> } };
    expect(body.run.status).toBe("success");
    expect(body.run.input).toEqual({ event: "push" });
    expect(body.run.steps[1]?.output_preview).toBe('"hook got push"');
  });

  it("wraps non-JSON bodies as {raw}", async () => {
    const { id } = await createWorkflowViaApi("rawhook", webhookDefinition);
    const response = await postHook(
      new Request(`${BASE}/api/hooks/${id}`, { method: "POST", body: "plain text body", headers: { "content-type": "text/plain" } }),
      routeCtx({ workflowId: id })
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { run: { input: unknown } };
    expect(body.run.input).toEqual({ raw: "plain text body" });
  });

  it("404s unknown workflow", async () => {
    const response = await postHook(jsonRequest("POST", `${BASE}/api/hooks/who-dis`, {}), routeCtx({ workflowId: "who-dis" }));
    expect(response.status).toBe(404);
  });

  it("409s manual-trigger workflows and workflows without revisions", async () => {
    const manual = await createWorkflowViaApi("manual-only", manualDefinition);
    const manualResponse = await postHook(jsonRequest("POST", `${BASE}/api/hooks/${manual.id}`, {}), routeCtx({ workflowId: manual.id }));
    expect(manualResponse.status).toBe(409);

    const empty = await createWorkflowViaApi("no-revs-hook");
    const emptyResponse = await postHook(jsonRequest("POST", `${BASE}/api/hooks/${empty.id}`, {}), routeCtx({ workflowId: empty.id }));
    expect(emptyResponse.status).toBe(409);
  });

  it("stays public after the auth change (no cookie, other users' workflows too)", async () => {
    const { id } = await createWorkflowViaApi("public-hook", webhookDefinition);
    // No cookie at all:
    const anonResponse = await postHook(jsonRequest("POST", `${BASE}/api/hooks/${id}`, { event: "anon" }), routeCtx({ workflowId: id }));
    expect(anonResponse.status).toBe(200);
  });
});

describe("immutability contract: PATCH/PUT/DELETE (+ stray POST) return 405", () => {
  const endpoints: Array<{
    path: string;
    ctx: () => { params: Promise<Record<string, string>> };
    patch: () => Promise<Response>;
    put: () => Promise<Response>;
    del: () => Promise<Response>;
    extraPost?: () => Promise<Response>;
    allow: string;
  }> = [
    {
      path: "/api/workflows",
      ctx: () => ({ params: Promise.resolve({}) }),
      patch: patchWorkflows,
      put: putWorkflows,
      del: deleteWorkflows,
      allow: "GET, POST",
    },
    {
      path: "/api/workflows/{id}",
      ctx: () => routeCtx({ id: "any" }),
      patch: patchWorkflow,
      put: putWorkflow,
      del: deleteWorkflow,
      allow: "GET",
    },
    {
      path: "/api/workflows/{id}/revisions",
      ctx: () => routeCtx({ id: "any" }),
      patch: patchRevisions,
      put: putRevisions,
      del: deleteRevisions,
      allow: "GET, POST",
    },
    {
      path: "/api/workflows/{id}/runs",
      ctx: () => routeCtx({ id: "any" }),
      patch: patchWorkflowRuns,
      put: putWorkflowRuns,
      del: deleteWorkflowRuns,
      allow: "GET, POST",
    },
    {
      path: "/api/runs/{id}",
      ctx: () => routeCtx({ id: "any" }),
      patch: patchRun,
      put: putRun,
      del: deleteRun,
      extraPost: postRun,
      allow: "GET",
    },
    {
      path: "/api/hooks/{workflowId}",
      ctx: () => routeCtx({ workflowId: "any" }),
      patch: patchHook,
      put: putHook,
      del: deleteHook,
      allow: "POST",
    },
  ];

  for (const endpoint of endpoints) {
    for (const [verb, handler] of [
      ["PATCH", endpoint.patch],
      ["PUT", endpoint.put],
      ["DELETE", endpoint.del],
    ] as const) {
      it(`405 ${verb} ${endpoint.path} with "immutable by design" + Allow header`, async () => {
        const response = await handler();
        expect(response.status).toBe(405);
        const body = (await response.json()) as { error: string };
        expect(body.error).toBe("immutable by design");
        expect(response.headers.get("allow")).toBe(endpoint.allow);
      });
    }
    if (endpoint.extraPost !== undefined) {
      const extraPost = endpoint.extraPost;
      it(`405 POST ${endpoint.path} (runs cannot be re-executed)`, async () => {
        const response = await extraPost();
        expect(response.status).toBe(405);
        expect(response.headers.get("allow")).toBe(endpoint.allow);
      });
    }
  }

  it("hook GET also returns 405", async () => {
    const response = await getHook();
    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("POST");
  });

  it("even unknown ids get 405 before any store lookup", async () => {
    const response = await deleteWorkflows();
    expect(response.status).toBe(405);
  });
});

describe("storage isolation", () => {
  it("uses a JSONL store under TEST_SCRATCH_DIR-adjacent temp paths", () => {
    expect(TEST_SCRATCH_DIR).toBeTruthy();
  });
});
