/**
 * Dev fallback store: an append-only JSONL file. Each line is one record
 * (workflow / revision / run); last-wins semantics apply, so a finished run
 * appends a full replacement record. Immutability of revisions is enforced
 * by not exposing any update/delete path.
 *
 * Every read re-loads the file: the file is the source of truth, so multiple
 * store instances (e.g. Next bundles pages and route handlers separately)
 * and concurrent dev processes always observe a consistent view.
 */

import { mkdir, appendFile, readFile } from "node:fs/promises";
import path from "node:path";
import { newId } from "../ids";
import { ValidationError } from "../errors";
import type { Definition, RunStatus, StepLogEntry } from "../schema";
import type {
  RevisionRecord,
  RunRecord,
  RunUpdate,
  Store,
  WorkflowRecord,
} from "./types";

type WorkflowJsonlRecord = { kind: "workflow"; id: string; name: string; created_at: string };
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
type JsonlRecord = WorkflowJsonlRecord | RevisionJsonlRecord | RunJsonlRecord;

function isWorkflowRecord(record: JsonlRecord): record is WorkflowJsonlRecord {
  return record.kind === "workflow";
}

function isRevisionRecord(record: JsonlRecord): record is RevisionJsonlRecord {
  return record.kind === "revision";
}

function isRunRecord(record: JsonlRecord): record is RunJsonlRecord {
  return record.kind === "run";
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
    }
  }

  private async append(record: JsonlRecord): Promise<void> {
    await mkdir(path.dirname(this.filePath), { recursive: true });
    await appendFile(this.filePath, JSON.stringify(record) + "\n", "utf8");
    this.apply(record);
  }

  async createWorkflow(name: string): Promise<WorkflowRecord> {
    if (name.trim() === "") throw new ValidationError("workflow name must not be empty");
    await this.sync();
    const record: WorkflowJsonlRecord = {
      kind: "workflow",
      id: newId(),
      name,
      created_at: new Date().toISOString(),
    };
    await this.append(record);
    return { id: record.id, name: record.name, created_at: record.created_at };
  }

  async getWorkflow(id: string): Promise<WorkflowRecord | null> {
    await this.sync();
    return this.workflows.get(id) ?? null;
  }

  async listWorkflows(): Promise<WorkflowRecord[]> {
    await this.sync();
    return [...this.workflows.values()].sort((a, b) => compareDesc(a.created_at, b.created_at));
  }

  async revisionCounts(): Promise<Record<string, number>> {
    await this.sync();
    const counts: Record<string, number> = {};
    for (const revision of this.revisions.values()) {
      counts[revision.workflow_id] = (counts[revision.workflow_id] ?? 0) + 1;
    }
    return counts;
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
}
