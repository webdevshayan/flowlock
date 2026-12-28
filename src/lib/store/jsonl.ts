/**
 * Dev fallback store: an append-only JSONL file. Each line is one record
 * (workflow / revision / run / user / session / schedule); last-wins
 * semantics apply, so a finished run appends a full replacement record.
 * Immutability of revisions is enforced by not exposing any update/delete
 * path. Deletes that do exist (sessions, schedules) are tombstone records.
 *
 * Every read re-loads the file: the file is the source of truth, so multiple
 * store instances (e.g. Next bundles pages and route handlers separately)
 * and concurrent dev processes always observe a consistent view.
 *
 * Concurrency note: the schedule claim (claimDueSchedule) is guarded by an
 * in-process async lock, which is only safe because JSONL dev mode is
 * single-instance by design — one Node process owns the file. Multi-instance
 * deployments must use the Turso store, whose claim is a single conditional
 * UPDATE ... RETURNING (production-safe).
 */

import { mkdir, appendFile, readFile } from "node:fs/promises";
import path from "node:path";
import { newId } from "../ids";
import { ConflictError, ValidationError } from "../errors";
import { parseLayout } from "../graph";
import type { Definition, RunStatus, ScheduleSpec, StepLogEntry } from "../schema";
import type {
  LayoutMap,
  RevisionRecord,
  RunRecord,
  RunUpdate,
  ScheduleRecord,
  SessionRecord,
  Store,
  UserRecord,
  WorkflowRecord,
} from "./types";

type WorkflowJsonlRecord = {
  kind: "workflow";
  id: string;
  name: string;
  created_at: string;
  user_id: string | null;
};
type RevisionJsonlRecord = {
  kind: "revision";
  id: string;
  workflow_id: string;
  rev: number;
  definition: Definition;
  note: string | null;
  created_at: string;
};
type RunJsonlRecord = {
  kind: "run";
  id: string;
  workflow_id: string;
  revision_id: string;
  status: RunStatus;
  input: unknown;
  steps: StepLogEntry[];
  error: string | null;
  started_at: string | null;
  finished_at: string | null;
};
type UserJsonlRecord = {
  kind: "user";
  id: string;
  email: string;
  password_hash: string;
  role: "owner" | "member";
  created_at: number;
};
type SessionJsonlRecord = {
  kind: "session";
  id: string;
  user_id: string;
  token_hash: string;
  expires_at: number;
  created_at: number;
};
type SessionDeleteJsonlRecord = { kind: "session_delete"; id: string };
type ScheduleJsonlRecord = {
  kind: "schedule";
  id: string;
  workflow_id: string;
  revision_id: string;
  spec: ScheduleSpec;
  next_run_at: number;
  last_run_at: number | null;
  enabled: number;
};
type ScheduleDeleteJsonlRecord = { kind: "schedule_delete"; workflow_id: string };
type LayoutJsonlRecord = {
  kind: "layout";
  workflow_id: string;
  layout: Record<string, { x: number; y: number }>;
  updated_at: string;
};
type JsonlRecord =
  | WorkflowJsonlRecord
  | RevisionJsonlRecord
  | RunJsonlRecord
  | UserJsonlRecord
  | SessionJsonlRecord
  | SessionDeleteJsonlRecord
  | ScheduleJsonlRecord
  | ScheduleDeleteJsonlRecord
  | LayoutJsonlRecord;

function isWorkflowRecord(record: JsonlRecord): record is WorkflowJsonlRecord {
  return record.kind === "workflow";
}

function isRevisionRecord(record: JsonlRecord): record is RevisionJsonlRecord {
  return record.kind === "revision";
}

function isRunRecord(record: JsonlRecord): record is RunJsonlRecord {
  return record.kind === "run";
}

function isUserRecord(record: JsonlRecord): record is UserJsonlRecord {
  return record.kind === "user";
}

function isSessionRecord(record: JsonlRecord): record is SessionJsonlRecord {
  return record.kind === "session";
}

function isSessionDeleteRecord(record: JsonlRecord): record is SessionDeleteJsonlRecord {
  return record.kind === "session_delete";
}

function isScheduleRecord(record: JsonlRecord): record is ScheduleJsonlRecord {
  return record.kind === "schedule";
}

function isScheduleDeleteRecord(record: JsonlRecord): record is ScheduleDeleteJsonlRecord {
  return record.kind === "schedule_delete";
}

function parseRecord(line: string): JsonlRecord | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (
    parsed !== null &&
    typeof parsed === "object" &&
    "kind" in parsed &&
    typeof (parsed as { kind: unknown }).kind === "string"
  ) {
    return parsed as JsonlRecord;
  }
  return null;
}

function compareDesc(a: string | null, b: string | null): number {
  // Newest first; nulls sort last.
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a < b ? 1 : a > b ? -1 : 0;
}

export class JsonlStore implements Store {
  readonly mode = "jsonl" as const;
  private readonly filePath: string;
  private readonly workflows = new Map<string, WorkflowRecord>();
  private readonly revisions = new Map<string, RevisionRecord>();
  private readonly runs = new Map<string, RunRecord>();
  private readonly users = new Map<string, UserRecord>();
  private readonly sessions = new Map<string, SessionRecord>();
  /** Keyed by workflow_id: one schedule row per workflow (upsert semantics). */
  private readonly schedules = new Map<string, ScheduleRecord>();
  /** Keyed by workflow_id: saved visual-editor canvas positions (replaceable). */
  private readonly layouts = new Map<string, LayoutMap>();
  /**
   * In-process mutex serializing schedule claims. JSONL dev mode is
   * single-instance, so process-local serialization is sufficient there;
   * see the class docstring for why Turso is the production-safe claim.
   */
  private claimLock: Promise<unknown> = Promise.resolve();

  constructor(filePath: string) {
    this.filePath = path.resolve(filePath);
  }

  get path(): string {
    return this.filePath;
  }

  async init(): Promise<void> {
    await this.sync();
  }

  /** Re-read the file and rebuild the in-memory view (last record wins). */
  private async sync(): Promise<void> {
    this.workflows.clear();
    this.revisions.clear();
    this.runs.clear();
    this.users.clear();
    this.sessions.clear();
    this.schedules.clear();
    this.layouts.clear();
    let content = "";
    try {
      content = await readFile(this.filePath, "utf8");
    } catch {
      return; // Missing file = empty store.
    }
    for (const line of content.split("\n")) {
      const trimmed = line.trim();
      if (trimmed === "") continue;
      const record = parseRecord(trimmed);
      if (record === null) continue; // Skip corrupt lines; dev log, not a transaction log.
      this.apply(record);
    }
  }

  private apply(record: JsonlRecord): void {
    if (isWorkflowRecord(record)) {
      this.workflows.set(record.id, {
        id: record.id,
        name: record.name,
        created_at: record.created_at,
        // Records written before auth carry no user_id: legacy/unowned.
        user_id: typeof record.user_id === "string" ? record.user_id : null,
      });
      return;
    }
    if (isRevisionRecord(record)) {
      this.revisions.set(record.id, {
        id: record.id,
        workflow_id: record.workflow_id,
        rev: record.rev,
        definition: record.definition,
        note: record.note,
        created_at: record.created_at,
      });
      return;
    }
    if (isRunRecord(record)) {
      this.runs.set(record.id, {
        id: record.id,
        workflow_id: record.workflow_id,
        revision_id: record.revision_id,
        status: record.status,
        input: record.input,
        steps: record.steps,
        error: record.error,
        started_at: record.started_at,
        finished_at: record.finished_at,
      });
      return;
    }
    if (isUserRecord(record)) {
      this.users.set(record.id, {
        id: record.id,
        email: record.email,
        password_hash: record.password_hash,
        role: record.role,
        created_at: record.created_at,
      });
      return;
    }
    if (isSessionRecord(record)) {
      this.sessions.set(record.id, {
        id: record.id,
        user_id: record.user_id,
        token_hash: record.token_hash,
        expires_at: record.expires_at,
        created_at: record.created_at,
      });
      return;
    }
    if (isSessionDeleteRecord(record)) {
      this.sessions.delete(record.id);
      return;
    }
    if (isScheduleRecord(record)) {
      if (
        typeof record.id !== "string" ||
        typeof record.workflow_id !== "string" ||
        typeof record.revision_id !== "string" ||
        typeof record.next_run_at !== "number" ||
        record.spec === null ||
        typeof record.spec !== "object"
      ) {
        return;
      }
      this.schedules.set(record.workflow_id, {
        id: record.id,
        workflow_id: record.workflow_id,
        revision_id: record.revision_id,
        spec: record.spec,
        next_run_at: record.next_run_at,
        last_run_at: typeof record.last_run_at === "number" ? record.last_run_at : null,
        enabled: record.enabled === 0 ? 0 : 1,
      });
      return;
    }
    if (isScheduleDeleteRecord(record)) {
      this.schedules.delete(record.workflow_id);
      return;
    }
    if (record.kind === "layout") {
      const layout = parseLayout(record.layout);
      this.layouts.set(record.workflow_id, layout);
      return;
    }
  }

  private async append(record: JsonlRecord): Promise<void> {
    await mkdir(path.dirname(this.filePath), { recursive: true });
    await appendFile(this.filePath, JSON.stringify(record) + "\n", "utf8");
    this.apply(record);
  }

  async createWorkflow(name: string, userId: string | null): Promise<WorkflowRecord> {
    if (name.trim() === "") throw new ValidationError("workflow name must not be empty");
    await this.sync();
    const record: WorkflowJsonlRecord = {
      kind: "workflow",
      id: newId(),
      name,
      created_at: new Date().toISOString(),
      user_id: userId,
    };
    await this.append(record);
    return {
      id: record.id,
      name: record.name,
      created_at: record.created_at,
      user_id: record.user_id,
    };
  }

  async getWorkflow(id: string): Promise<WorkflowRecord | null> {
    await this.sync();
    return this.workflows.get(id) ?? null;
  }

  async listWorkflows(userId: string): Promise<WorkflowRecord[]> {
    await this.sync();
    return [...this.workflows.values()]
      .filter((workflow) => workflow.user_id === userId || workflow.user_id === null)
      .sort((a, b) => compareDesc(a.created_at, b.created_at));
  }

  async revisionCounts(): Promise<Record<string, number>> {
    await this.sync();
    const counts: Record<string, number> = {};
    for (const revision of this.revisions.values()) {
      counts[revision.workflow_id] = (counts[revision.workflow_id] ?? 0) + 1;
    }
    return counts;
  }

  async latestRevisions(): Promise<Record<string, RevisionRecord>> {
    await this.sync();
    const latest: Record<string, RevisionRecord> = {};
    for (const revision of this.revisions.values()) {
      const current = latest[revision.workflow_id];
      if (current === undefined || revision.rev > current.rev) {
        latest[revision.workflow_id] = revision;
      }
    }
    return latest;
  }

  async createRevision(
    workflowId: string,
    definition: Definition,
    note: string | null
  ): Promise<RevisionRecord> {
    await this.sync();
    const existing = [...this.revisions.values()].filter(
      (revision) => revision.workflow_id === workflowId
    );
    const maxRev = existing.reduce((acc, rev) => Math.max(acc, rev.rev), 0);
    const record: RevisionJsonlRecord = {
      kind: "revision",
      id: newId(),
      workflow_id: workflowId,
      rev: maxRev + 1,
      definition,
      note,
      created_at: new Date().toISOString(),
    };
    await this.append(record);
    return {
      id: record.id,
      workflow_id: record.workflow_id,
      rev: record.rev,
      definition: record.definition,
      note: record.note,
      created_at: record.created_at,
    };
  }

  async listRevisions(workflowId: string): Promise<RevisionRecord[]> {
    await this.sync();
    return [...this.revisions.values()]
      .filter((revision) => revision.workflow_id === workflowId)
      .sort((a, b) => a.rev - b.rev);
  }

  async getRevision(id: string): Promise<RevisionRecord | null> {
    await this.sync();
    return this.revisions.get(id) ?? null;
  }

  async getLatestRevision(workflowId: string): Promise<RevisionRecord | null> {
    const list = await this.listRevisions(workflowId);
    return list.length > 0 ? (list[list.length - 1] ?? null) : null;
  }

  async createRun(workflowId: string, revisionId: string, input: unknown): Promise<RunRecord> {
    await this.sync();
    const record: RunJsonlRecord = {
      kind: "run",
      id: newId(),
      workflow_id: workflowId,
      revision_id: revisionId,
      status: "queued",
      input,
      steps: [],
      error: null,
      started_at: null,
      finished_at: null,
    };
    await this.append(record);
    return {
      id: record.id,
      workflow_id: record.workflow_id,
      revision_id: record.revision_id,
      status: record.status,
      input: record.input,
      steps: record.steps,
      error: record.error,
      started_at: record.started_at,
      finished_at: record.finished_at,
    };
  }

  async finishRun(runId: string, update: RunUpdate): Promise<RunRecord | null> {
    await this.sync();
    const existing = this.runs.get(runId);
    if (existing === undefined) return null;
    const record: RunJsonlRecord = {
      kind: "run",
      id: existing.id,
      workflow_id: existing.workflow_id,
      revision_id: existing.revision_id,
      status: update.status,
      input: existing.input,
      steps: update.steps,
      error: update.error,
      started_at: update.started_at,
      finished_at: update.finished_at,
    };
    await this.append(record);
    return this.runs.get(runId) ?? null;
  }

  async listRuns(workflowId: string, revisionId?: string): Promise<RunRecord[]> {
    await this.sync();
    return [...this.runs.values()]
      .filter((run) => run.workflow_id === workflowId)
      .filter((run) => revisionId === undefined || run.revision_id === revisionId)
      .sort((a, b) => compareDesc(a.started_at ?? a.finished_at, b.started_at ?? b.finished_at));
  }

  async getRun(id: string): Promise<RunRecord | null> {
    await this.sync();
    return this.runs.get(id) ?? null;
  }

  // --- auth ---

  async createUser(email: string, passwordHash: string, role: "owner" | "member"): Promise<UserRecord> {
    await this.sync();
    const normalized = email.trim().toLowerCase();
    const taken = [...this.users.values()].some((user) => user.email === normalized);
    if (taken) {
      throw new ConflictError("email is already registered");
    }
    const record: UserJsonlRecord = {
      kind: "user",
      id: newId(),
      email: normalized,
      password_hash: passwordHash,
      role,
      created_at: Date.now(),
    };
    await this.append(record);
    return {
      id: record.id,
      email: record.email,
      password_hash: record.password_hash,
      role: record.role,
      created_at: record.created_at,
    };
  }

  async getUserByEmail(email: string): Promise<UserRecord | null> {
    await this.sync();
    const normalized = email.trim().toLowerCase();
    for (const user of this.users.values()) {
      if (user.email === normalized) return user;
    }
    return null;
  }

  async getUser(id: string): Promise<UserRecord | null> {
    await this.sync();
    return this.users.get(id) ?? null;
  }

  async countUsers(): Promise<number> {
    await this.sync();
    return this.users.size;
  }

  async createSession(userId: string, tokenHash: string, expiresAtMs: number): Promise<SessionRecord> {
    await this.sync();
    const record: SessionJsonlRecord = {
      kind: "session",
      id: newId(),
      user_id: userId,
      token_hash: tokenHash,
      expires_at: expiresAtMs,
      created_at: Date.now(),
    };
    await this.append(record);
    return {
      id: record.id,
      user_id: record.user_id,
      token_hash: record.token_hash,
      expires_at: record.expires_at,
      created_at: record.created_at,
    };
  }

  async getSessionByTokenHash(tokenHash: string): Promise<SessionRecord | null> {
    await this.sync();
    for (const session of this.sessions.values()) {
      if (session.token_hash === tokenHash) return session;
    }
    return null;
  }

  async deleteSession(sessionId: string): Promise<void> {
    await this.sync();
    await this.append({ kind: "session_delete", id: sessionId });
  }

  async deleteExpiredSessions(userId: string, nowMs: number): Promise<void> {
    await this.sync();
    const expired = [...this.sessions.values()].filter(
      (session) => session.user_id === userId && session.expires_at <= nowMs
    );
    for (const session of expired) {
      await this.append({ kind: "session_delete", id: session.id });
    }
  }

  // --- schedules ---

  async upsertSchedule(record: ScheduleRecord): Promise<void> {
    await this.sync();
    await this.append({
      kind: "schedule",
      id: record.id,
      workflow_id: record.workflow_id,
      revision_id: record.revision_id,
      spec: record.spec,
      next_run_at: record.next_run_at,
      last_run_at: record.last_run_at,
      enabled: record.enabled,
    });
  }

  async clearSchedule(workflowId: string): Promise<void> {
    await this.sync();
    const existing = this.schedules.get(workflowId);
    if (existing === undefined) return; // Nothing to clear; avoid tombstone spam.
    await this.append({ kind: "schedule_delete", workflow_id: workflowId });
  }

  async listSchedules(): Promise<ScheduleRecord[]> {
    await this.sync();
    return [...this.schedules.values()];
  }

  async getScheduleByWorkflowId(workflowId: string): Promise<ScheduleRecord | null> {
    await this.sync();
    return this.schedules.get(workflowId) ?? null;
  }

  async listDueSchedules(nowMs: number, limit: number): Promise<ScheduleRecord[]> {
    const schedules = await this.listSchedules();
    return schedules
      .filter((schedule) => schedule.enabled === 1 && schedule.next_run_at <= nowMs)
      .sort((a, b) => a.next_run_at - b.next_run_at)
      .slice(0, Math.max(0, limit));
  }

  /**
   * Atomic claim under the in-process lock: re-reads the file, re-checks
   * due-ness (so a claim that raced with another caller in this process
   * fails cleanly), then appends the updated schedule record.
   */
  async claimDueSchedule(
    scheduleId: string,
    nowMs: number,
    nextRunAtMs: number
  ): Promise<ScheduleRecord | null> {
    const run = this.claimLock.then(async () => {
      await this.sync();
      const existing = [...this.schedules.values()].find((schedule) => schedule.id === scheduleId);
      if (
        existing === undefined ||
        existing.enabled !== 1 ||
        existing.next_run_at > nowMs
      ) {
        return null;
      }
      const record: ScheduleJsonlRecord = {
        kind: "schedule",
        id: existing.id,
        workflow_id: existing.workflow_id,
        revision_id: existing.revision_id,
        spec: existing.spec,
        next_run_at: nextRunAtMs,
        last_run_at: nowMs,
        enabled: existing.enabled,
      };
      await this.append(record);
      return this.schedules.get(existing.workflow_id) ?? null;
    });
    this.claimLock = run.catch(() => undefined);
    return run;
  }

  async updateSchedule(
    scheduleId: string,
    patch: { next_run_at?: number; enabled?: number }
  ): Promise<void> {
    await this.sync();
    const existing = [...this.schedules.values()].find((schedule) => schedule.id === scheduleId);
    if (existing === undefined) return;
    await this.append({
      kind: "schedule",
      id: existing.id,
      workflow_id: existing.workflow_id,
      revision_id: existing.revision_id,
      spec: existing.spec,
      next_run_at: patch.next_run_at ?? existing.next_run_at,
      last_run_at: existing.last_run_at,
      enabled: patch.enabled ?? existing.enabled,
    });
  }

  // --- visual editor layout ---

  async getLayout(workflowId: string): Promise<LayoutMap | null> {
    await this.sync();
    return this.layouts.get(workflowId) ?? null;
  }

  async saveLayout(workflowId: string, layout: LayoutMap): Promise<void> {
    await this.sync();
    const record: LayoutJsonlRecord = {
      kind: "layout",
      workflow_id: workflowId,
      layout,
      updated_at: new Date().toISOString(),
    };
    await this.append(record);
  }
}
