/**
 * Schedule-trigger support. Two responsibilities:
 * 1. syncSchedule — after a workflow is created or a revision deployed,
 *    replace the workflow's schedules row (delete+insert semantics via
 *    upsert/clear) from the revision's trigger node, recomputing
 *    next_run_at from now.
 * 2. runSchedulerTick — POST /api/scheduler/tick: claim every due schedule
 *    (atomic per row) and execute its pinned revision.
 *
 * The schedules table is engine-internal state, NOT immutable revision
 * data: rows are replaced on every deploy and rewritten on every claim.
 */

import { newId } from "./ids";
import type { Definition, ScheduleSpec } from "./schema";
import { nextCronFire, parseCronExpression } from "./cron";
import { getStore } from "./storage";
import { executeRun } from "./runner";
import type { ScheduleRecord, Store } from "./store/types";

/** Fallback next_run_at for specs that can never fire (e.g. cron "0 0 30 2 *"): ~5 years out. */
const NEVER_FIRE_BACKOFF_MS = 5 * 365 * 24 * 60 * 60 * 1000;
/** Cap per tick: at most this many schedules are claimed and executed. */
export const MAX_TICK_RUNS = 25;

/** Extract the schedule spec from a definition's trigger node, or null. */
export function scheduleSpecFromDefinition(definition: Definition): ScheduleSpec | null {
  const trigger = definition.nodes[0];
  if (trigger !== undefined && trigger.type === "trigger" && trigger.trigger === "schedule") {
    return trigger.spec ?? null;
  }
  return null;
}

/** Interval math: next fire = base + N minutes (documented; no catch-up backlog). */
export function nextIntervalFire(everyMinutes: number, baseMs: number): number {
  return baseMs + everyMinutes * 60_000;
}

/**
 * Next fire for a spec from `nowMs`. `every` fires N minutes from the base;
 * `cron` computes the next matching minute in UTC (no DST handling — a
 * "30 2 * * *" cron fires at 02:30 UTC, always). Returns null only when a
 * cron can never fire; callers fall back to the never-fire backoff.
 */
export function computeNextRunMs(spec: ScheduleSpec, nowMs: number): number | null {
  if (typeof spec.every === "number") {
    return nextIntervalFire(spec.every, nowMs);
  }
  if (typeof spec.cron === "string") {
    return nextCronFire(parseCronExpression(spec.cron), nowMs);
  }
  return null;
}

/** Human summary for UI surfaces (list + detail pages). */
export function describeSpec(spec: ScheduleSpec): string {
  if (typeof spec.every === "number") {
    return spec.every === 1 ? "every minute" : `every ${spec.every} minutes`;
  }
  if (typeof spec.cron === "string") {
    return `cron "${spec.cron}" (UTC)`;
  }
  return "schedule";
}

/**
 * Replace the workflow's schedule row from the given revision's definition.
 * Workflows whose trigger is webhook/manual end up with NO schedule row.
 */
export async function syncSchedule(
  store: Store,
  workflowId: string,
  revisionId: string,
  definition: Definition,
  nowMs: number = Date.now()
): Promise<void> {
  const spec = scheduleSpecFromDefinition(definition);
  if (spec === null) {
    await store.clearSchedule(workflowId);
    return;
  }
  const next = computeNextRunMs(spec, nowMs);
  const record: ScheduleRecord = {
    id: newId(),
    workflow_id: workflowId,
    revision_id: revisionId,
    spec,
    next_run_at: next ?? nowMs + NEVER_FIRE_BACKOFF_MS,
    last_run_at: null,
    enabled: 1,
  };
  await store.upsertSchedule(record);
}

export interface TickResultItem {
  workflow_id: string;
  run_id: string | null;
  ok: boolean;
}

export interface TickResult {
  /** Schedules atomically claimed by this tick (excludes claims lost to a concurrent tick). */
  claimed: number;
  /** Runs executed in-request. */
  ran: number;
  /** Runs whose workflow execution reported status "failed". */
  failed: number;
  results: TickResultItem[];
}

/**
 * One scheduler tick. For each enabled schedule with next_run_at <= now,
 * atomically claim it (single conditional UPDATE ... RETURNING on Turso;
 * in-process lock + rewrite on the JSONL dev store), then execute the
 * claimed schedule's pinned revision synchronously. A concurrent caller can
 * only lose claims — never duplicate a run — so double-ticks are harmless
 * and an open tick endpoint can only trigger runs that were already due.
 */
export async function runSchedulerTick(
  store: Store = getStore(),
  nowMs: number = Date.now()
): Promise<TickResult> {
  await store.init();
  const due = await store.listDueSchedules(nowMs, MAX_TICK_RUNS);
  const result: TickResult = { claimed: 0, ran: 0, failed: 0, results: [] };

  for (const schedule of due) {
    // Compute the next fire BEFORE claiming; the claim writes it.
    const next = computeNextRunMs(schedule.spec, nowMs);
    if (next === null) {
      // A cron that can never fire: push it far into the future and skip
      // execution (counted as claimed; it was due only in the backoff sense).
      await store.claimDueSchedule(schedule.id, nowMs, nowMs + NEVER_FIRE_BACKOFF_MS);
      result.claimed += 1;
      continue;
    }
    const claimed = await store.claimDueSchedule(schedule.id, nowMs, next);
    if (claimed === null) {
      // Lost the race to a concurrent tick — the run belongs to that caller.
      continue;
    }
    result.claimed += 1;

    const input = { trigger: "schedule", scheduled_at: new Date(nowMs).toISOString() };
    const run = await executeRun(claimed.workflow_id, claimed.revision_id, input);
    result.ran += 1;
    const ok = run.status === "success";
    if (!ok) result.failed += 1;
    result.results.push({ workflow_id: claimed.workflow_id, run_id: run.id, ok });
  }

  return result;
}
