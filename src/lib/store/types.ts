/**
 * Storage interface. Two implementations ship:
 * - TursoStore: production, over Turso's HTTP v2 pipeline API (plain fetch).
 * - JsonlStore: dev fallback, an append-only JSONL file (last record wins).
 */

import type { Definition, RunStatus, StepLogEntry } from "../schema";

export interface WorkflowRecord {
  id: string;
  name: string;
  created_at: string;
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

export interface Store {
  readonly mode: "turso" | "jsonl";
  /** Idempotent schema creation (CREATE ... IF NOT EXISTS). */
  init(): Promise<void>;
  createWorkflow(name: string): Promise<WorkflowRecord>;
  getWorkflow(id: string): Promise<WorkflowRecord | null>;
  listWorkflows(): Promise<WorkflowRecord[]>;
  /** Map of workflow_id -> revision count. */
  revisionCounts(): Promise<Record<string, number>>;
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
}
