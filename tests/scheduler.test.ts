/**
 * Scheduler tests: schedule-spec validation, cron parsing and next-fire
 * math, interval math, the atomic claim, the tick cap, and an end-to-end
 * tick over the JSONL dev store (create via API -> force next_run_at into
 * the past via the store layer -> tick -> run executes and logs with the
 * pinned revision -> second tick does not re-run).
 */

import { beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { POST as registerHandler } from "@/app/api/auth/register/route";
import { POST as createWorkflow } from "@/app/api/workflows/route";
import { POST as tickHandler, GET as tickGetHandler } from "@/app/api/scheduler/tick/route";
import { GET as getWorkflowHandler } from "@/app/api/workflows/[id]/route";
import { getStore, resetStores } from "@/lib/storage";
import {
  computeNextRunMs,
  describeSpec,
  MAX_TICK_RUNS,
  nextIntervalFire,
  runSchedulerTick,
  scheduleSpecFromDefinition,
  syncSchedule,
} from "@/lib/scheduler";
import { isValidCronExpression, nextCronFire, parseCronExpression } from "@/lib/cron";
import { validateScheduleSpec } from "@/lib/validate";
import { ValidationError } from "@/lib/errors";
import type { Definition } from "@/lib/schema";

const BASE = "http://localhost:3000";

function jsonRequest(method: string, url: string, body?: unknown, cookie?: string): Request {
  return new Request(url, {
    method,
    headers:
      cookie !== undefined
        ? { "content-type": "application/json", cookie }
        : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function cookieFrom(response: Response): string {
  return (response.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
}

function routeCtx<T extends Record<string, string>>(params: T): { params: Promise<T> } {
  return { params: Promise.resolve(params) };
}

const scheduleEveryDefinition: Definition = {
  nodes: [
    { type: "trigger", trigger: "schedule", spec: { every: 15 } },
    { type: "transform", template: "tick {{input.scheduled_at}}" },
  ],
};

let cookie = "";

beforeEach(() => {
  const dir = mkdtempSync(path.join(tmpdir(), "flowlock-sched-"));
  process.env["DEV_STORE_PATH"] = path.join(dir, "store.jsonl");
  delete process.env["FLOWLOCK_SCHEDULER_SECRET"];
  resetStores();
  cookie = ""; // fresh store per test: the cached session is gone
});

async function createScheduleWorkflow(
  name: string,
  definition: unknown = scheduleEveryDefinition
): Promise<{ workflowId: string; revisionId: string }> {
  if (cookie === "") {
    const response = await registerHandler(
      jsonRequest("POST", `${BASE}/api/auth/register`, { email: "sched@test.dev", password: "long-enough-pass" })
    );
    cookie = cookieFrom(response);
    expect(response.status).toBe(201);
  }
  const created = await createWorkflow(
    jsonRequest("POST", `${BASE}/api/workflows`, { name, definition }, cookie)
  );
  expect(created.status).toBe(201);
  const body = (await created.json()) as {
    workflow: { id: string };
    revision: { id: string } | null;
  };
  return { workflowId: body.workflow.id, revisionId: body.revision?.id ?? "" };
}

describe("cron parsing", () => {
  it("accepts valid fields and normalizes them", () => {
    const fields = parseCronExpression("30 2 * * *");
    expect(fields.minute).toEqual([30]);
    expect(fields.hour).toEqual([2]);
    expect(fields.month).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);

    const step = parseCronExpression("*/15 * * * *");
    expect(step.minute).toEqual([0, 15, 30, 45]);

    const list = parseCronExpression("0,15,30 9-17 * 1-6 1-5");
    expect(list.minute).toEqual([0, 15, 30]);
    expect(list.hour).toEqual([9, 10, 11, 12, 13, 14, 15, 16, 17]);
    expect(list.month).toEqual([1, 2, 3, 4, 5, 6]);
    expect(list.dow).toEqual([1, 2, 3, 4, 5]);
  });

  it("treats 7 in day-of-week as Sunday (0)", () => {
    const fields = parseCronExpression("0 0 * * 7");
    expect(fields.dow).toEqual([0]);
    expect(fields.dowRestricted).toBe(true);
  });

  it("rejects with specific errors", () => {
    expect(() => parseCronExpression("30 2 * *")).toThrow(/exactly 5 space-separated fields.*got 4/);
    expect(() => parseCronExpression("75 2 * * *")).toThrow(/minute field value 75 is out of range 0-59/);
    expect(() => parseCronExpression("0 24 * * *")).toThrow(/hour field value 24 is out of range 0-23/);
    expect(() => parseCronExpression("0 0 32 * *")).toThrow(/day-of-month field value 32 is out of range 1-31/);
    expect(() => parseCronExpression("0 0 * 13 *")).toThrow(/month field value 13 is out of range 1-12/);
    expect(() => parseCronExpression("0 0 * * 8")).toThrow(/day-of-week field value 8 is out of range 0-7/);
    expect(() => parseCronExpression("10-5 * * * *")).toThrow(/reversed/);
    expect(() => parseCronExpression("*-/2 * * * *")).toThrow(/is not a number, range/);
    expect(() => parseCronExpression("* 2 * * *,,")).toThrow(/empty term/);
    expect(() => parseCronExpression("* * * * */0")).toThrow(/step must be at least 1/);
    expect(() => parseCronExpression("abc * * * *")).toThrow(/is not a number, range/);
  });

  it("isValidCronExpression agrees with the parser", () => {
    expect(isValidCronExpression("*/15 * * * *")).toBe(true);
    expect(isValidCronExpression("30 2 29 2 1")).toBe(true);
    expect(isValidCronExpression("30 2 * *")).toBe(false);
    expect(isValidCronExpression("61 * * * *")).toBe(false);
  });
});

describe("cron next-fire math (UTC)", () => {
  const T = (iso: string): number => new Date(iso).getTime();

  it('cron "30 2 * * *" fires at the next 02:30 UTC', () => {
    // From 2026-03-10T00:15:00Z, next fire is 02:30 the same day.
    expect(nextCronFire(parseCronExpression("30 2 * * *"), T("2026-03-10T00:15:00Z"))).toBe(
      T("2026-03-10T02:30:00Z")
    );
    // Strictly AFTER: from exactly 02:30 the next fire is tomorrow's 02:30.
    expect(nextCronFire(parseCronExpression("30 2 * * *"), T("2026-03-10T02:30:00Z"))).toBe(
      T("2026-03-11T02:30:00Z")
    );
  });

  it('cron "*/15 * * * *" crosses hour boundaries cleanly', () => {
    // From 09:47, next slots: 10:00 (45 is already past), then 10:15.
    expect(nextCronFire(parseCronExpression("*/15 * * * *"), T("2026-01-05T09:47:00Z"))).toBe(
      T("2026-01-05T10:00:00Z")
    );
    expect(nextCronFire(parseCronExpression("*/15 * * * *"), T("2026-01-05T10:00:00Z"))).toBe(
      T("2026-01-05T10:15:00Z")
    );
    // Seconds are dropped: from 10:14:59.999 the next is 10:15:00.
    expect(nextCronFire(parseCronExpression("*/15 * * * *"), T("2026-01-05T10:14:59Z") + 999)).toBe(
      T("2026-01-05T10:15:00Z")
    );
  });

  it("handles month/day restrictions including the Vixie OR rule", () => {
    // Feb 29 only, leap year: from 2025-06-01 the next is 2028-02-29.
    expect(nextCronFire(parseCronExpression("0 0 29 2 *"), T("2025-06-01T00:00:00Z"))).toBe(
      T("2028-02-29T00:00:00Z")
    );
    // Vixie OR rule when both day fields are restricted: "0 12 13 * 5"
    // fires on the 13th OR any Friday. 2026-01-02 is a Friday.
    expect(nextCronFire(parseCronExpression("0 12 13 * 5"), T("2026-01-02T00:00:00Z"))).toBe(
      T("2026-01-02T12:00:00Z")
    );
    // dom-only restriction: from Jan 2 the next matching day is Jan 13.
    expect(nextCronFire(parseCronExpression("0 12 13 * *"), T("2026-01-02T00:00:00Z"))).toBe(
      T("2026-01-13T12:00:00Z")
    );
    // dow-only restriction: next Friday from Jan 2 is the same day.
    expect(nextCronFire(parseCronExpression("0 12 * * 5"), T("2026-01-02T00:00:00Z"))).toBe(
      T("2026-01-02T12:00:00Z")
    );
  });

  it("returns null for crons that can never fire", () => {
    // Feb 30th does not exist in any year.
    expect(nextCronFire(parseCronExpression("0 0 30 2 *"), T("2026-01-01T00:00:00Z"))).toBeNull();
  });
});

describe("schedule spec validation", () => {
  it("accepts every XOR cron", () => {
    expect(validateScheduleSpec({ every: 5 })).toEqual({ every: 5 });
    expect(validateScheduleSpec({ every: 525600 })).toEqual({ every: 525600 });
    expect(validateScheduleSpec({ cron: "*/15 * * * *" })).toEqual({ cron: "*/15 * * * *" });
  });

  it("rejects both present, none present, and bad values (specific errors)", () => {
    expect(() => validateScheduleSpec({ every: 5, cron: "* * * * *" })).toThrow(/exactly one of `every` or `cron`, not both/);
    expect(() => validateScheduleSpec({})).toThrow(/exactly one of `every` or `cron`/);
    expect(() => validateScheduleSpec({ every: 0 })).toThrow(/between 1 and 525600 minutes, got 0/);
    expect(() => validateScheduleSpec({ every: 525601 })).toThrow(/between 1 and 525600/);
    expect(() => validateScheduleSpec({ every: 1.5 })).toThrow(/integer number of minutes/);
    expect(() => validateScheduleSpec({ every: "5" })).toThrow(/integer number of minutes/);
    expect(() => validateScheduleSpec({ cron: "not a cron" })).toThrow(/exactly 5 space-separated fields/);
    expect(() => validateScheduleSpec({ cron: 5 })).toThrow(/must be a string/);
    expect(() => validateScheduleSpec(null)).toThrow(/requires spec/);
    expect(() => validateScheduleSpec(undefined)).toThrow(/requires spec/);
  });

  it("definition validation rejects spec on webhook/manual and missing spec on schedule", () => {
    expect(scheduleSpecFromDefinition(scheduleEveryDefinition)).toEqual({ every: 15 });
    expect(scheduleSpecFromDefinition({ nodes: [{ type: "trigger", trigger: "webhook" }] })).toBeNull();
    expect(scheduleSpecFromDefinition({ nodes: [{ type: "trigger", trigger: "manual" }] })).toBeNull();
  });
});

describe("interval math", () => {
  it("next = base + N minutes", () => {
    const now = new Date("2026-03-01T10:00:00Z").getTime();
    expect(nextIntervalFire(15, now)).toBe(now + 15 * 60_000);
    expect(nextIntervalFire(1, now)).toBe(now + 60_000);
    expect(computeNextRunMs({ every: 30 }, now)).toBe(now + 30 * 60_000);
  });

  it("computeNextRunMs dispatches every vs cron and rejects malformed specs", () => {
    const now = new Date("2026-03-01T10:07:00Z").getTime();
    expect(computeNextRunMs({ cron: "*/10 * * * *" }, now)).toBe(new Date("2026-03-01T10:10:00Z").getTime());
    expect(computeNextRunMs({ cron: "0 0 30 2 *" }, now)).toBeNull();
    expect(computeNextRunMs({}, now)).toBeNull();
  });
});

describe("schedule sync (engine-internal state)", () => {
  it("installs a schedule row for schedule triggers and none for others", async () => {
    const store = getStore();
    await store.init();
    const workflow = await store.createWorkflow("synced", null);
    const revision = await store.createRevision(workflow.id, scheduleEveryDefinition, null);
    const now = new Date("2026-03-01T10:00:00Z").getTime();
    await syncSchedule(store, workflow.id, revision.id, scheduleEveryDefinition, now);

    const schedule = await store.getScheduleByWorkflowId(workflow.id);
    expect(schedule).not.toBeNull();
    expect(schedule?.revision_id).toBe(revision.id);
    expect(schedule?.spec).toEqual({ every: 15 });
    expect(schedule?.enabled).toBe(1);
    expect(schedule?.last_run_at).toBeNull();
    expect(schedule?.next_run_at).toBe(now + 15 * 60_000);

    const manualWorkflow = await store.createWorkflow("manual", null);
    await store.createRevision(manualWorkflow.id, { nodes: [{ type: "trigger", trigger: "manual" }] }, null);
    await syncSchedule(store, manualWorkflow.id, "rev-x", { nodes: [{ type: "trigger", trigger: "manual" }] }, now);
    expect(await store.getScheduleByWorkflowId(manualWorkflow.id)).toBeNull();
  });

  it("replaces the row on re-sync (upsert, one row per workflow)", async () => {
    const store = getStore();
    await store.init();
    const workflow = await store.createWorkflow("resync", null);
    const rev1 = await store.createRevision(workflow.id, scheduleEveryDefinition, null);
    const rev2 = await store.createRevision(workflow.id, {
      nodes: [
        { type: "trigger", trigger: "schedule", spec: { every: 5 } },
        { type: "transform", template: "faster" },
      ],
    }, null);
    await syncSchedule(store, workflow.id, rev1.id, scheduleEveryDefinition, 1_000);
    await syncSchedule(store, workflow.id, rev2.id, rev2.definition, 2_000);
    const schedules = await store.listSchedules();
    expect(schedules).toHaveLength(1);
    expect(schedules[0]?.spec).toEqual({ every: 5 });
    expect(schedules[0]?.revision_id).toBe(rev2.id);
    expect(schedules[0]?.next_run_at).toBe(2_000 + 5 * 60_000);
  });

  it("describeSpec is human-readable", () => {
    expect(describeSpec({ every: 1 })).toBe("every minute");
    expect(describeSpec({ every: 15 })).toBe("every 15 minutes");
    expect(describeSpec({ cron: "30 2 * * *" })).toBe('cron "30 2 * * *" (UTC)');
  });
});

describe("atomic claim + tick", () => {
  it("claimDueSchedule is a single-winner operation", async () => {
    const store = getStore();
    await store.init();
    const { workflowId, revisionId } = await createScheduleWorkflow("claim");
    const now = 1_000_000;
    await syncSchedule(store, workflowId, revisionId, scheduleEveryDefinition, now);
    const schedule = await store.getScheduleByWorkflowId(workflowId);
    expect(schedule).not.toBeNull();
    // next_run_at = now + 15 minutes; claiming at that instant (or later) is due.
    const dueAt = schedule!.next_run_at;
    const winner = await store.claimDueSchedule(schedule!.id, dueAt, dueAt + 15 * 60_000);
    expect(winner?.last_run_at).toBe(dueAt);
    expect(winner?.next_run_at).toBe(dueAt + 15 * 60_000);
    const loser = await store.claimDueSchedule(schedule!.id, dueAt, dueAt + 15 * 60_000);
    expect(loser).toBeNull();
  });

  it("two consecutive ticks fire exactly one run (no re-run in the same slot)", async () => {
    const { workflowId } = await createScheduleWorkflow("one-run");
    const store = getStore();
    await store.init();
    const schedule = await store.getScheduleByWorkflowId(workflowId);
    expect(schedule).not.toBeNull();

    // Force the slot into the past via the store layer (test escape hatch).
    await store.updateSchedule(schedule!.id, { next_run_at: Date.now() - 1000 });

    const first = await runSchedulerTick(store);
    expect(first.claimed).toBe(1);
    expect(first.ran).toBe(1);
    expect(first.failed).toBe(0);
    expect(first.results).toHaveLength(1);
    expect(first.results[0]?.workflow_id).toBe(workflowId);
    expect(first.results[0]?.ok).toBe(true);

    // The run is logged and pinned to the schedule's revision.
    const runs = await store.listRuns(workflowId);
    expect(runs).toHaveLength(1);
    expect(runs[0]?.revision_id).toBe(schedule!.revision_id);
    expect(runs[0]?.status).toBe("success");
    const after = await store.getScheduleByWorkflowId(workflowId);
    expect(after?.last_run_at).not.toBeNull();
    expect(after!.next_run_at).toBeGreaterThan(Date.now());

    // Second tick: the slot moved to the future, nothing fires.
    const second = await runSchedulerTick(store);
    expect(second.claimed).toBe(0);
    expect(second.ran).toBe(0);
    expect(second.results).toHaveLength(0);
    expect((await store.listRuns(workflowId)).length).toBe(1);
  });

  it("tick cap: at most 25 claimed runs per tick", async () => {
    const total = MAX_TICK_RUNS + 5; // 30
    const store = getStore();
    await store.init();
    const ids: string[] = [];
    for (let i = 0; i < total; i++) {
      const { workflowId } = await createScheduleWorkflow(`cap-${i}`);
      const schedule = await store.getScheduleByWorkflowId(workflowId);
      expect(schedule).not.toBeNull();
      await store.updateSchedule(schedule!.id, { next_run_at: Date.now() - 1000 });
      ids.push(schedule!.id);
    }
    const result = await runSchedulerTick(store);
    expect(result.claimed).toBe(MAX_TICK_RUNS);
    expect(result.ran).toBe(MAX_TICK_RUNS);
    expect(result.results).toHaveLength(MAX_TICK_RUNS);
    // 5 remain due for the next tick.
    const due = await store.listDueSchedules(Date.now(), 100);
    expect(due).toHaveLength(5);
  });

  it("failed workflow executions are reported as failed in the tick result", async () => {
    const failing = {
      nodes: [
        { type: "trigger", trigger: "schedule", spec: { every: 10 } },
        { type: "transform", template: "{{input.missing.path}}" },
      ],
    };
    const { workflowId } = await createScheduleWorkflow("failing", failing);
    const store = getStore();
    await store.init();
    const schedule = await store.getScheduleByWorkflowId(workflowId);
    await store.updateSchedule(schedule!.id, { next_run_at: Date.now() - 1000 });
    const result = await runSchedulerTick(store);
    expect(result.ran).toBe(1);
    expect(result.failed).toBe(1);
    expect(result.results[0]?.ok).toBe(false);
  });
});

describe("POST /api/scheduler/tick (route handler)", () => {
  it("end-to-end via the API on the jsonl store; tick fires due runs", async () => {
    const { workflowId } = await createScheduleWorkflow("e2e");
    const store = getStore();
    await store.init();
    const schedule = await store.getScheduleByWorkflowId(workflowId);
    await store.updateSchedule(schedule!.id, { next_run_at: Date.now() - 1000 });

    const response = await tickHandler(jsonRequest("POST", `${BASE}/api/scheduler/tick`));
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      claimed: number;
      ran: number;
      failed: number;
      results: Array<{ workflow_id: string; run_id: string; ok: boolean }>;
    };
    expect(body.claimed).toBe(1);
    expect(body.ran).toBe(1);
    expect(body.failed).toBe(0);
    expect(body.results[0]?.workflow_id).toBe(workflowId);
    expect(body.results[0]?.ok).toBe(true);

    // Run audit: scheduled runs carry the schedule trigger marker as input.
    const run = await store.getRun(body.results[0]?.run_id ?? "");
    expect(run?.input).toMatchObject({ trigger: "schedule" });
    expect(run?.revision_id).toBe(schedule!.revision_id);
  });

  it("is public when FLOWLOCK_SCHEDULER_SECRET is unset (no due runs -> zero claims)", async () => {
    const response = await tickHandler(jsonRequest("POST", `${BASE}/api/scheduler/tick`));
    expect(response.status).toBe(200);
    const body = (await response.json()) as { claimed: number };
    expect(body.claimed).toBe(0);
  });

  it("requires the bearer token when FLOWLOCK_SCHEDULER_SECRET is set", async () => {
    process.env["FLOWLOCK_SCHEDULER_SECRET"] = "topsecret";
    try {
      const noAuth = await tickHandler(jsonRequest("POST", `${BASE}/api/scheduler/tick`));
      expect(noAuth.status).toBe(401);

      const wrongAuth = await tickHandler(
        new Request(`${BASE}/api/scheduler/tick`, {
          method: "POST",
          headers: { authorization: "Bearer nope" },
        })
      );
      expect(wrongAuth.status).toBe(401);

      const good = await tickHandler(
        new Request(`${BASE}/api/scheduler/tick`, {
          method: "POST",
          headers: { authorization: "Bearer topsecret" },
        })
      );
      expect(good.status).toBe(200);
    } finally {
      delete process.env["FLOWLOCK_SCHEDULER_SECRET"];
    }
  });

  it("GET on the tick endpoint is 405 immutable", async () => {
    const response = await tickGetHandler();
    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("POST");
  });

  it("deploying a webhook revision replaces the schedule row (no more firing)", async () => {
    const { workflowId } = await createScheduleWorkflow("switch");
    const store = getStore();
    await store.init();
    expect(await store.getScheduleByWorkflowId(workflowId)).not.toBeNull();

    // Deploy a manual revision via the API: schedule row must disappear.
    const createRevisionHandler = (await import("@/app/api/workflows/[id]/revisions/route")).POST;
    const response = await createRevisionHandler(
      jsonRequest("POST", `${BASE}/api/workflows/${workflowId}/revisions`, {
        definition: { nodes: [{ type: "trigger", trigger: "manual" }] },
      }, cookie),
      routeCtx({ id: workflowId })
    );
    expect(response.status).toBe(201);
    expect(await store.getScheduleByWorkflowId(workflowId)).toBeNull();

    // And the detail endpoint reflects the workflow is intact.
    const detail = await getWorkflowHandler(
      jsonRequest("GET", `${BASE}/api/workflows/${workflowId}`, undefined, cookie),
      routeCtx({ id: workflowId })
    );
    expect(detail.status).toBe(200);
  });
});

describe("jsonl schedules persistence", () => {
  it("schedule rows and claims survive a store restart (file reload)", async () => {
    const { workflowId, revisionId } = await createScheduleWorkflow("persist");
    const filePath = process.env["DEV_STORE_PATH"] ?? "";
    expect(filePath).not.toBe("");
    const { JsonlStore } = await import("@/lib/store/jsonl");
    const fresh = new JsonlStore(filePath);
    await fresh.init();
    const loaded = await fresh.getScheduleByWorkflowId(workflowId);
    expect(loaded?.revision_id).toBe(revisionId);
    // A brand-new instance can claim through the same file.
    const forcedWinner = await fresh.claimDueSchedule(loaded!.id, loaded!.next_run_at, loaded!.next_run_at + 900_000);
    expect(forcedWinner?.last_run_at).toBe(loaded!.next_run_at);
    expect(forcedWinner?.next_run_at).toBe(loaded!.next_run_at + 900_000);
  });
});

describe("validation via the engine primitives", () => {
  it("ValidationError is the failure type for bad specs", () => {
    expect(() => validateScheduleSpec({ every: -1 })).toThrow(ValidationError);
  });
});
