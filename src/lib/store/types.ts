/**
 * Storage interface. Two implementations ship:
 * - TursoStore: production, over Turso's HTTP v2 pipeline API (plain fetch).
 * - JsonlStore: dev fallback, an append-only JSONL file (last record wins).
 */

import type { Definition, RunStatus, ScheduleSpec, StepLogEntry } from "../schema";
import type { LayoutMap } from "../graph";

export interface WorkflowRecord {
  id: string;
  name: string;
  created_at: string;
  /**
   * Creator's user id, or null for legacy/unowned workflows created before
   * auth existed. Unowned workflows are visible to every signed-in user
   * (backfill compatibility); new workflows always carry their creator.
   */
  user_id: string | null;
}

export interface RevisionRecord {
  id: string;
  workflow_id: string;
  rev: number;
  definition: Definition;
  note: string | null;
  created_at: string;
}

export interface RunRecord {
  id: string;
  workflow_id: string;
  revision_id: string;
  status: RunStatus;
  input: unknown;
  steps: StepLogEntry[];
  error: string | null;
  started_at: string | null;
  finished_at: string | null;
}

export interface RunUpdate {
  status: RunStatus;
  steps: StepLogEntry[];
  error: string | null;
  started_at: string;
  finished_at: string;
}

export interface UserRecord {
  id: string;
  email: string;
  password_hash: string;
  role: "owner" | "member";
  /** Epoch ms. */
  created_at: number;
}

export interface SessionRecord {
  id: string;
  user_id: string;
  /** SHA-256 hex of the session token; the raw token never touches the store. */
  token_hash: string;
  /** Epoch ms; expired sessions are invalid. */
  expires_at: number;
  /** Epoch ms. */
  created_at: number;
}

/**
 * Engine-internal scheduling state for workflows whose latest revision has a
 * `schedule` trigger. This table is NOT immutable revision data — rows are
 * replaced on every deploy and rewritten on every claim. Documented as such
 * on purpose: the immutability contract covers workflows/revisions/runs only.
 */
export interface ScheduleRecord {
  id: string;
  workflow_id: string;
  revision_id: string;
  spec: ScheduleSpec;
  /** Epoch ms of the next due fire. */
  next_run_at: number;
  /** Epoch ms of the last claimed fire, or null before the first claim. */
  last_run_at: number | null;
  /** 1 = enabled (only value ever written today). */
  enabled: number;
}

/**
 * Saved canvas positions for the visual editor, keyed by graph node id.
 * Layout is UI state — NOT immutable revision data — so it may be replaced
 * freely (same contract class as schedules).
 */
export type { LayoutMap };

export interface Store {
  readonly mode: "turso" | "jsonl";
  /** Idempotent schema creation (CREATE ... IF NOT EXISTS). */
  init(): Promise<void>;
  createWorkflow(name: string, userId: string | null): Promise<WorkflowRecord>;
  getWorkflow(id: string): Promise<WorkflowRecord | null>;
  /**
   * Workflows visible to the given user: their own plus legacy/unowned
   * (user_id IS NULL) ones, newest first. Passing a user id is required —
   * the caller decides isolation; the store only filters.
   */
  listWorkflows(userId: string): Promise<WorkflowRecord[]>;
  /** Map of workflow_id -> revision count. */
  revisionCounts(): Promise<Record<string, number>>;
  /** Latest revision per workflow in one call (for list views). */
  latestRevisions(): Promise<Record<string, RevisionRecord>>;
  /** Append a new revision; rev is max(existing)+1 (starts at 1). */
  createRevision(workflowId: string, definition: Definition, note: string | null): Promise<RevisionRecord>;
  listRevisions(workflowId: string): Promise<RevisionRecord[]>;
  getRevision(id: string): Promise<RevisionRecord | null>;
  getLatestRevision(workflowId: string): Promise<RevisionRecord | null>;
  createRun(workflowId: string, revisionId: string, input: unknown): Promise<RunRecord>;
  finishRun(runId: string, update: RunUpdate): Promise<RunRecord | null>;
  /** Runs for a workflow, newest first, optionally pinned to a revision. */
  listRuns(workflowId: string, revisionId?: string): Promise<RunRecord[]>;
  getRun(id: string): Promise<RunRecord | null>;

  // --- auth ---

  /** Create a user; throws ConflictError when the email is already registered. */
  createUser(email: string, passwordHash: string, role: "owner" | "member"): Promise<UserRecord>;
  getUserByEmail(email: string): Promise<UserRecord | null>;
  getUser(id: string): Promise<UserRecord | null>;
  /** Number of users (0 until the first registration; the first user becomes owner). */
  countUsers(): Promise<number>;
  createSession(userId: string, tokenHash: string, expiresAtMs: number): Promise<SessionRecord>;
  getSessionByTokenHash(tokenHash: string): Promise<SessionRecord | null>;
  deleteSession(sessionId: string): Promise<void>;
  /** Delete this user's expired sessions (called after a successful sign-in). */
  deleteExpiredSessions(userId: string, nowMs: number): Promise<void>;

  // --- schedules (engine-internal state, not immutable revision data) ---

  /**
   * Insert or replace the workflow's schedule row in one atomic statement.
   * Workflows whose trigger is not schedule have NO row — use clearSchedule.
   */
  upsertSchedule(record: ScheduleRecord): Promise<void>;
  /** Remove the workflow's schedule row (webhook/manual triggers, none pending). */
  clearSchedule(workflowId: string): Promise<void>;
  listSchedules(): Promise<ScheduleRecord[]>;
  getScheduleByWorkflowId(workflowId: string): Promise<ScheduleRecord | null>;
  /**
   * Due schedules (enabled, next_run_at <= nowMs), oldest due first, capped
   * by the caller before claiming.
   */
  listDueSchedules(nowMs: number, limit: number): Promise<ScheduleRecord[]>;
  /**
   * Atomic claim: rewrite next_run_at/last_run_at ONLY IF the row is still
   * enabled and still due (next_run_at <= nowMs). Returns the updated record
   * for exactly one winning caller; null when someone else claimed it first.
   * The JSONL store guards this with an in-process lock + rewrite, which is
   * safe only for the single-instance dev mode; Turso is the
   * production-safe claim (single conditional UPDATE ... RETURNING).
   */
  claimDueSchedule(scheduleId: string, nowMs: number, nextRunAtMs: number): Promise<ScheduleRecord | null>;
  /**
   * Force engine-internal schedule fields (test/admin escape hatch; e.g.
   * pulling next_run_at into the past to make a tick fire immediately).
   */
  updateSchedule(scheduleId: string, patch: { next_run_at?: number; enabled?: number }): Promise<void>;

  // --- visual editor layout (UI state, replaceable) ---

  /** Saved canvas positions for the workflow, or null when none saved. */
  getLayout(workflowId: string): Promise<LayoutMap | null>;
  /** Replace the workflow's saved canvas positions (upsert semantics). */
  saveLayout(workflowId: string, layout: LayoutMap): Promise<void>;
}
