/**
 * Production store: Turso over the HTTP v2 pipeline API using plain fetch —
 * no native dependencies, so it runs anywhere Node runs (including Vercel).
 *
 * API: POST https://{dbHost}/v2/pipeline
 *      Authorization: Bearer <TURSO_AUTH_TOKEN>
 *      {"requests": [{"type": "execute", "stmt": {"sql": "...", "args": [...]}}]}
 */

import { newId } from "../ids";
import { ValidationError } from "../errors";
import { safeStringify } from "../stringify";
import type { Definition, RunStatus, StepLogEntry } from "../schema";
import { MIGRATION_STATEMENTS } from "./migrations";
import type {
  RevisionRecord,
  RunRecord,
  RunUpdate,
  Store,
  WorkflowRecord,
} from "./types";

/**
 * Convert a Turso database URL into the pipeline endpoint.
 * Accepts "libsql://db-org.turso.io" and "https://db-org.turso.io".
 */
export function tursoPipelineUrl(databaseUrl: string): string {
  const trimmed = databaseUrl.trim().replace(/\/+$/, "");
  const withHttps =
    trimmed.startsWith("libsql://") || trimmed.startsWith("wss://")
      ? `https://${trimmed.slice(trimmed.indexOf("://") + 3)}`
      : trimmed.startsWith("https://") || trimmed.startsWith("http://")
        ? trimmed
        : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(withHttps);
  } catch {
    throw new ValidationError(`TURSO_DATABASE_URL is not a valid URL: ${databaseUrl}`);
  }
  if (parsed.hostname === "") {
    throw new ValidationError(`TURSO_DATABASE_URL has no host: ${databaseUrl}`);
  }
  parsed.pathname = "/v2/pipeline";
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString();
}

interface HranaValue {
  // Plain JSON value or a typed object (hrana spec).
  type?: string;
  value?: unknown;
  base64?: string;
}

/**
 * Decode one hrana value cell. Turso normally sends plain JSON values, but
 * typed encodings (integer/float/text/blob as objects) are handled too.
 */
export function decodeHranaValue(cell: unknown): unknown {
  if (cell === null || cell === undefined) return null;
  if (
    typeof cell === "string" ||
    typeof cell === "number" ||
    typeof cell === "boolean"
  ) {
    return cell;
  }
  if (Array.isArray(cell)) return cell;
  if (typeof cell === "object") {
    const typed = cell as HranaValue;
    if (typeof typed.base64 === "string") return typed.base64;
    if (typed.value !== undefined) {
      if (typed.type === "integer" && typeof typed.value === "string") {
        const parsed = Number(typed.value);
        return Number.isFinite(parsed) ? parsed : typed.value;
      }
      return typed.value;
    }
  }
  return cell;
}

export interface PipelineResultRow {
  cols: string[];
  rows: unknown[][];
}

interface PipelineResult {
  type: string;
  error?: { message?: string };
  response?: { result?: PipelineResultRow };
}

interface PipelineRequestBody {
  requests: Array<{
    type: "execute" | "close";
    stmt?: { sql: string; args?: unknown[] };
  }>;
}

export function decodeResultRow(result: PipelineResultRow): Record<string, unknown>[] {
  return result.rows.map((row) => {
    const record: Record<string, unknown> = {};
    result.cols.forEach((col, index) => {
      const cell = row[index];
      record[col] = decodeHranaValue(cell);
    });
    return record;
  });
}

export class TursoStore implements Store {
  readonly mode = "turso" as const;
  private readonly endpoint: string;
  private readonly authToken: string;
  private readonly fetchImpl: typeof fetch;
  private initPromise: Promise<void> | null = null;

  constructor(databaseUrl: string, authToken: string, fetchImpl: typeof fetch = fetch) {
    this.endpoint = tursoPipelineUrl(databaseUrl);
    this.authToken = authToken;
    this.fetchImpl = fetchImpl;
  }

  async init(): Promise<void> {
    this.initPromise ??= (async () => {
      await this.pipeline(MIGRATION_STATEMENTS.map((sql) => ({ sql, args: [] })));
    })();
    await this.initPromise;
  }

  private async pipeline(
    statements: Array<{ sql: string; args?: unknown[] }>
  ): Promise<PipelineResultRow[]> {
    const body: PipelineRequestBody = {
      requests: statements.map((statement) => ({
        type: "execute",
        stmt: { sql: statement.sql, args: statement.args ?? [] },
      })),
    };
    const response = await this.fetchImpl(this.endpoint, {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.authToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw new Error(
        `turso pipeline request failed with status ${response.status}: ${detail.slice(0, 500)}`
      );
    }
    const payload: unknown = await response.json();
    if (
      payload === null ||
      typeof payload !== "object" ||
      !Array.isArray((payload as { results?: unknown }).results)
    ) {
      throw new Error("turso pipeline response is malformed (missing results array)");
    }
    const results = (payload as { results: PipelineResult[] }).results;
    const rows: PipelineResultRow[] = [];
    for (const result of results) {
      if (result.type === "error") {
        throw new Error(`turso statement failed: ${result.error?.message ?? "unknown error"}`);
      }
      const inner = result.response?.result;
      if (inner !== undefined) rows.push(inner);
    }
    return rows;
  }

  private async query(sql: string, args: unknown[] = []): Promise<Record<string, unknown>[]> {
    await this.init();
    const [result] = await this.pipeline([{ sql, args }]);
    if (result === undefined) return [];
    return decodeResultRow(result);
  }

  private async execute(sql: string, args: unknown[] = []): Promise<void> {
    await this.init();
    await this.pipeline([{ sql, args }]);
  }

  async createWorkflow(name: string): Promise<WorkflowRecord> {
    if (name.trim() === "") throw new ValidationError("workflow name must not be empty");
    const id = newId();
    const created_at = new Date().toISOString();
    await this.execute("INSERT INTO workflows (id, name, created_at) VALUES (?, ?, ?)", [
      id,
      name,
      created_at,
    ]);
    return { id, name, created_at };
  }

  async getWorkflow(id: string): Promise<WorkflowRecord | null> {
    const rows = await this.query("SELECT id, name, created_at FROM workflows WHERE id = ?", [id]);
    return this.toWorkflow(rows[0]);
  }

  async listWorkflows(): Promise<WorkflowRecord[]> {
    const rows = await this.query(
      "SELECT id, name, created_at FROM workflows ORDER BY created_at DESC"
    );
    return rows.map((row) => this.toWorkflow(row) as WorkflowRecord);
  }

  private toWorkflow(row: Record<string, unknown> | undefined): WorkflowRecord | null {
    if (row === undefined) return null;
    if (typeof row["id"] !== "string" || typeof row["name"] !== "string") return null;
    return {
      id: row["id"],
      name: row["name"],
      created_at: typeof row["created_at"] === "string" ? row["created_at"] : "",
    };
  }

  async revisionCounts(): Promise<Record<string, number>> {
    const rows = await this.query(
      "SELECT workflow_id, COUNT(*) AS count FROM revisions GROUP BY workflow_id"
    );
    const counts: Record<string, number> = {};
    for (const row of rows) {
      const workflowId = row["workflow_id"];
      const count = row["count"];
      if (typeof workflowId === "string" && typeof count === "number") {
        counts[workflowId] = count;
      }
    }
    return counts;
  }

  async createRevision(
    workflowId: string,
    definition: Definition,
    note: string | null
  ): Promise<RevisionRecord> {
    await this.init();
    const id = newId();
    const created_at = new Date().toISOString();
    // Single atomic statement: rev = max(existing)+1, protected by the
    // UNIQUE(workflow_id, rev) index against concurrent deploys.
    const rows = await this.query(
      `INSERT INTO revisions (id, workflow_id, rev, definition, note, created_at)
       SELECT ?, ?, COALESCE(MAX(rev), 0) + 1, ?, ?, ?
       FROM revisions WHERE workflow_id = ?
       RETURNING id, workflow_id, rev, definition, note, created_at`,
      [id, workflowId, safeStringify(definition), note, created_at, workflowId]
    );
    const row = rows[0];
    if (row === undefined) {
      throw new Error("turso revision insert returned no row");
    }
    return this.toRevision(row) as RevisionRecord;
  }

  async listRevisions(workflowId: string): Promise<RevisionRecord[]> {
    const rows = await this.query(
      "SELECT id, workflow_id, rev, definition, note, created_at FROM revisions WHERE workflow_id = ? ORDER BY rev ASC",
      [workflowId]
    );
    return rows.map((row) => this.toRevision(row) as RevisionRecord);
  }

  async getRevision(id: string): Promise<RevisionRecord | null> {
    const rows = await this.query(
      "SELECT id, workflow_id, rev, definition, note, created_at FROM revisions WHERE id = ?",
      [id]
    );
    const row = rows[0];
    return row === undefined ? null : this.toRevision(row);
  }

  async getLatestRevision(workflowId: string): Promise<RevisionRecord | null> {
    const rows = await this.query(
      "SELECT id, workflow_id, rev, definition, note, created_at FROM revisions WHERE workflow_id = ? ORDER BY rev DESC LIMIT 1",
      [workflowId]
    );
    const row = rows[0];
    return row === undefined ? null : this.toRevision(row);
  }

  private toRevision(row: Record<string, unknown> | undefined): RevisionRecord | null {
    if (row === undefined) return null;
    if (typeof row["id"] !== "string" || typeof row["workflow_id"] !== "string") return null;
    const definitionRaw = row["definition"];
    let definition: Definition;
    try {
      const parsed = JSON.parse(typeof definitionRaw === "string" ? definitionRaw : "null") as unknown;
      definition = parsed as Definition;
    } catch {
      throw new Error("stored revision definition is not valid JSON");
    }
    return {
      id: row["id"],
      workflow_id: row["workflow_id"],
      rev: typeof row["rev"] === "number" ? row["rev"] : Number(row["rev"] ?? 0),
      definition,
      note: typeof row["note"] === "string" ? row["note"] : null,
      created_at: typeof row["created_at"] === "string" ? row["created_at"] : "",
    };
  }

  async createRun(workflowId: string, revisionId: string, input: unknown): Promise<RunRecord> {
    const id = newId();
    await this.execute(
      "INSERT INTO runs (id, workflow_id, revision_id, status, input, steps, error, started_at, finished_at) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL)",
      [id, workflowId, revisionId, "queued", safeStringify(input), "[]"]
    );
    const run = await this.getRun(id);
    if (run === null) throw new Error("turso run insert could not be read back");
    return run;
  }

  async finishRun(runId: string, update: RunUpdate): Promise<RunRecord | null> {
    await this.execute(
      "UPDATE runs SET status = ?, steps = ?, error = ?, started_at = ?, finished_at = ? WHERE id = ?",
      [
        update.status,
        safeStringify(update.steps),
        update.error,
        update.started_at,
        update.finished_at,
        runId,
      ]
    );
    return this.getRun(runId);
  }

  async listRuns(workflowId: string, revisionId?: string): Promise<RunRecord[]> {
    const where = revisionId !== undefined
      ? "WHERE workflow_id = ? AND revision_id = ?"
      : "WHERE workflow_id = ?";
    const args = revisionId !== undefined ? [workflowId, revisionId] : [workflowId];
    const rows = await this.query(
      `SELECT id, workflow_id, revision_id, status, input, steps, error, started_at, finished_at
       FROM runs ${where} ORDER BY COALESCE(started_at, finished_at) DESC`,
      args
    );
    return rows.map((row) => this.toRun(row) as RunRecord);
  }

  async getRun(id: string): Promise<RunRecord | null> {
    const rows = await this.query(
      "SELECT id, workflow_id, revision_id, status, input, steps, error, started_at, finished_at FROM runs WHERE id = ?",
      [id]
    );
    const row = rows[0];
    return row === undefined ? null : this.toRun(row);
  }

  private toRun(row: Record<string, unknown> | undefined): RunRecord | null {
    if (row === undefined) return null;
    if (typeof row["id"] !== "string") return null;
    const inputRaw = row["input"];
    const stepsRaw = row["steps"];
    let input: unknown = null;
    let steps: StepLogEntry[] = [];
    try {
      input = JSON.parse(typeof inputRaw === "string" ? inputRaw : "null") as unknown;
    } catch {
      input = null;
    }
    try {
      const parsed = JSON.parse(typeof stepsRaw === "string" ? stepsRaw : "[]") as unknown;
      steps = Array.isArray(parsed) ? (parsed as StepLogEntry[]) : [];
    } catch {
      steps = [];
    }
    return {
      id: row["id"],
      workflow_id: typeof row["workflow_id"] === "string" ? row["workflow_id"] : "",
      revision_id: typeof row["revision_id"] === "string" ? row["revision_id"] : "",
      status: (typeof row["status"] === "string" ? row["status"] : "queued") as RunStatus,
      input,
      steps,
      error: typeof row["error"] === "string" ? row["error"] : null,
      started_at: typeof row["started_at"] === "string" ? row["started_at"] : null,
      finished_at: typeof row["finished_at"] === "string" ? row["finished_at"] : null,
    };
  }
}
