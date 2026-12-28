/**
 * Production store: Turso over the HTTP v2 pipeline API using plain fetch —
 * no native dependencies, so it runs anywhere Node runs (including Vercel).
 *
 * API: POST https://{dbHost}/v2/pipeline
 *      Authorization: Bearer <TURSO_AUTH_TOKEN>
 *      {"requests": [{"type": "execute", "stmt": {"sql": "...", "args": [...]}}]}
 */

import { newId } from "../ids";
import { ConflictError, ValidationError } from "../errors";
import { safeStringify } from "../stringify";
import type { Definition, RunStatus, ScheduleSpec, StepLogEntry } from "../schema";
import { MIGRATION_STATEMENTS } from "./migrations";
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
import { parseLayout } from "../graph";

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
  cols: Array<string | { name?: unknown }>;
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
      // The live pipeline API returns column names either as plain strings or
      // as `{name}` objects (Hrana v2 allows both); only the string form was
      // ever handled, which mis-keyed every column and made lookups return
      // null — caught against a real Turso database.
      const name =
        typeof col === "string"
          ? col
          : typeof (col as { name?: unknown }).name === "string"
            ? ((col as { name: string }).name)
            : String(col);
      record[name] = decodeHranaValue(row[index]);
    });
    return record;
  });
}

/**
 * Encode plain JS values as Hrana protocol Values. The pipeline API rejects raw
 * JSON scalars with "invalid type: integer `…`, expected internally tagged enum
 * Value", so every arg must be tagged. Caught only against a live Turso — the
 * unit suite covers decoding, and encoding passed through untouched.
 */
export function encodeHranaArgs(args: unknown[]): unknown[] {
  return args.map((value) => {
    if (value === null || value === undefined) return { type: "null" };
    if (typeof value === "number") {
      // The live pipeline API deserializes integer values from JSON strings
      // (i64-safe encoding): a JSON number fails with "expected a borrowed
      // string". Floats stay JSON numbers.
      return Number.isInteger(value)
        ? { type: "integer", value: String(value) }
        : { type: "float", value };
    }
    if (typeof value === "boolean") return { type: "bool", value };
    return { type: "text", value: String(value) };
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
      // Legacy-database patch first: workflows.user_id was added after v0.1, and
      // MIGRATION_STATEMENTS below creates an index on that column — so on a
      // pre-v0.2 database the column must exist before the batch runs, or the
      // index statement fails the whole pipeline. Fresh databases don't have the
      // table yet, so "no such table" is swallowed too (the batch below creates
      // workflows with the column included). SQLite has no ADD COLUMN IF NOT
      // EXISTS; see migrations.ts for the rationale.
      try {
        await this.pipeline([{ sql: "ALTER TABLE workflows ADD COLUMN user_id TEXT", args: [] }]);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (!/duplicate column|no such table/i.test(message)) {
          throw err;
        }
      }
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
        stmt: { sql: statement.sql, args: encodeHranaArgs(statement.args ?? []) },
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

  async createWorkflow(name: string, userId: string | null): Promise<WorkflowRecord> {
    if (name.trim() === "") throw new ValidationError("workflow name must not be empty");
    const id = newId();
    const created_at = new Date().toISOString();
    await this.execute(
      "INSERT INTO workflows (id, name, created_at, user_id) VALUES (?, ?, ?, ?)",
      [id, name, created_at, userId]
    );
    return { id, name, created_at, user_id: userId };
  }

  async getWorkflow(id: string): Promise<WorkflowRecord | null> {
    const rows = await this.query("SELECT id, name, created_at, user_id FROM workflows WHERE id = ?", [id]);
    return this.toWorkflow(rows[0]);
  }

  async listWorkflows(userId: string): Promise<WorkflowRecord[]> {
    const rows = await this.query(
      "SELECT id, name, created_at, user_id FROM workflows WHERE user_id IS NULL OR user_id = ? ORDER BY created_at DESC",
      [userId]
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
      user_id: typeof row["user_id"] === "string" ? row["user_id"] : null,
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

  async latestRevisions(): Promise<Record<string, RevisionRecord>> {
    const rows = await this.query(
      `SELECT r.id, r.workflow_id, r.rev, r.definition, r.note, r.created_at
       FROM revisions r
       JOIN (
         SELECT workflow_id, MAX(rev) AS max_rev FROM revisions GROUP BY workflow_id
       ) m ON r.workflow_id = m.workflow_id AND r.rev = m.max_rev`
    );
    const latest: Record<string, RevisionRecord> = {};
    for (const row of rows) {
      const revision = this.toRevision(row);
      if (revision !== null) {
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

  // --- auth ---

  async createUser(email: string, passwordHash: string, role: "owner" | "member"): Promise<UserRecord> {
    const id = newId();
    const created_at = Date.now();
    try {
      await this.execute(
        "INSERT INTO users (id, email, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?)",
        [id, email.trim().toLowerCase(), passwordHash, role, created_at]
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (/UNIQUE constraint failed/i.test(message)) {
        throw new ConflictError("email is already registered");
      }
      throw err;
    }
    return { id, email: email.trim().toLowerCase(), password_hash: passwordHash, role, created_at };
  }

  private toUser(row: Record<string, unknown> | undefined): UserRecord | null {
    if (row === undefined) return null;
    if (
      typeof row["id"] !== "string" ||
      typeof row["email"] !== "string" ||
      typeof row["password_hash"] !== "string"
    ) {
      return null;
    }
    return {
      id: row["id"],
      email: row["email"],
      password_hash: row["password_hash"],
      role: row["role"] === "owner" ? "owner" : "member",
      created_at: typeof row["created_at"] === "number" ? row["created_at"] : Number(row["created_at"] ?? 0),
    };
  }

  async getUserByEmail(email: string): Promise<UserRecord | null> {
    const rows = await this.query(
      "SELECT id, email, password_hash, role, created_at FROM users WHERE email = ?",
      [email.trim().toLowerCase()]
    );
    return this.toUser(rows[0]);
  }

  async getUser(id: string): Promise<UserRecord | null> {
    const rows = await this.query(
      "SELECT id, email, password_hash, role, created_at FROM users WHERE id = ?",
      [id]
    );
    return this.toUser(rows[0]);
  }

  async countUsers(): Promise<number> {
    const rows = await this.query("SELECT COUNT(*) AS count FROM users");
    const count = rows[0]?.["count"];
    return typeof count === "number" ? count : 0;
  }

  private toSession(row: Record<string, unknown> | undefined): SessionRecord | null {
    if (row === undefined) return null;
    if (
      typeof row["id"] !== "string" ||
      typeof row["user_id"] !== "string" ||
      typeof row["token_hash"] !== "string"
    ) {
      return null;
    }
    return {
      id: row["id"],
      user_id: row["user_id"],
      token_hash: row["token_hash"],
      expires_at: typeof row["expires_at"] === "number" ? row["expires_at"] : Number(row["expires_at"] ?? 0),
      created_at: typeof row["created_at"] === "number" ? row["created_at"] : Number(row["created_at"] ?? 0),
    };
  }

  async createSession(userId: string, tokenHash: string, expiresAtMs: number): Promise<SessionRecord> {
    const id = newId();
    const created_at = Date.now();
    await this.execute(
      "INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)",
      [id, userId, tokenHash, expiresAtMs, created_at]
    );
    return { id, user_id: userId, token_hash: tokenHash, expires_at: expiresAtMs, created_at };
  }

  async getSessionByTokenHash(tokenHash: string): Promise<SessionRecord | null> {
    const rows = await this.query(
      "SELECT id, user_id, token_hash, expires_at, created_at FROM sessions WHERE token_hash = ?",
      [tokenHash]
    );
    return this.toSession(rows[0]);
  }

  async deleteSession(sessionId: string): Promise<void> {
    await this.execute("DELETE FROM sessions WHERE id = ?", [sessionId]);
  }

  async deleteExpiredSessions(userId: string, nowMs: number): Promise<void> {
    await this.execute("DELETE FROM sessions WHERE user_id = ? AND expires_at <= ?", [userId, nowMs]);
  }

  // --- schedules (engine-internal state) ---

  private toSchedule(row: Record<string, unknown> | undefined): ScheduleRecord | null {
    if (row === undefined) return null;
    if (
      typeof row["id"] !== "string" ||
      typeof row["workflow_id"] !== "string" ||
      typeof row["revision_id"] !== "string" ||
      typeof row["next_run_at"] !== "number"
    ) {
      return null;
    }
    let spec: ScheduleSpec;
    try {
      const parsed = JSON.parse(typeof row["spec"] === "string" ? row["spec"] : "null") as unknown;
      if (parsed === null || typeof parsed !== "object") throw new Error("not an object");
      spec = parsed as ScheduleSpec;
    } catch {
      throw new Error("stored schedule spec is not valid JSON");
    }
    return {
      id: row["id"],
      workflow_id: row["workflow_id"],
      revision_id: row["revision_id"],
      spec,
      next_run_at: row["next_run_at"],
      last_run_at: typeof row["last_run_at"] === "number" ? row["last_run_at"] : null,
      enabled: row["enabled"] === 0 ? 0 : 1,
    };
  }

  private static readonly SCHEDULE_COLUMNS =
    "id, workflow_id, revision_id, spec, next_run_at, last_run_at, enabled";

  async upsertSchedule(record: ScheduleRecord): Promise<void> {
    await this.execute(
      `INSERT INTO schedules (id, workflow_id, revision_id, spec, next_run_at, last_run_at, enabled)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(workflow_id) DO UPDATE SET
         id = excluded.id,
         revision_id = excluded.revision_id,
         spec = excluded.spec,
         next_run_at = excluded.next_run_at,
         last_run_at = excluded.last_run_at,
         enabled = excluded.enabled`,
      [
        record.id,
        record.workflow_id,
        record.revision_id,
        safeStringify(record.spec),
        record.next_run_at,
        record.last_run_at,
        record.enabled,
      ]
    );
  }

  async clearSchedule(workflowId: string): Promise<void> {
    await this.execute("DELETE FROM schedules WHERE workflow_id = ?", [workflowId]);
  }

  async listSchedules(): Promise<ScheduleRecord[]> {
    const rows = await this.query(`SELECT ${TursoStore.SCHEDULE_COLUMNS} FROM schedules`);
    return rows.map((row) => this.toSchedule(row) as ScheduleRecord);
  }

  async getScheduleByWorkflowId(workflowId: string): Promise<ScheduleRecord | null> {
    const rows = await this.query(
      `SELECT ${TursoStore.SCHEDULE_COLUMNS} FROM schedules WHERE workflow_id = ?`,
      [workflowId]
    );
    return this.toSchedule(rows[0]);
  }

  async listDueSchedules(nowMs: number, limit: number): Promise<ScheduleRecord[]> {
    const rows = await this.query(
      `SELECT ${TursoStore.SCHEDULE_COLUMNS} FROM schedules
       WHERE enabled = 1 AND next_run_at <= ? ORDER BY next_run_at ASC LIMIT ?`,
      [nowMs, Math.max(0, Math.floor(limit))]
    );
    return rows.map((row) => this.toSchedule(row) as ScheduleRecord);
  }

  async claimDueSchedule(
    scheduleId: string,
    nowMs: number,
    nextRunAtMs: number
  ): Promise<ScheduleRecord | null> {
    // Atomic claim: exactly one caller's UPDATE matches while the row is
    // still due; RETURNING distinguishes the winner from the losers.
    const rows = await this.query(
      `UPDATE schedules SET next_run_at = ?, last_run_at = ?
       WHERE id = ? AND enabled = 1 AND next_run_at <= ?
       RETURNING ${TursoStore.SCHEDULE_COLUMNS}`,
      [nextRunAtMs, nowMs, scheduleId, nowMs]
    );
    return this.toSchedule(rows[0]);
  }

  async updateSchedule(
    scheduleId: string,
    patch: { next_run_at?: number; enabled?: number }
  ): Promise<void> {
    if (patch.next_run_at !== undefined) {
      await this.execute("UPDATE schedules SET next_run_at = ? WHERE id = ?", [
        patch.next_run_at,
        scheduleId,
      ]);
    }
    if (patch.enabled !== undefined) {
      await this.execute("UPDATE schedules SET enabled = ? WHERE id = ?", [
        patch.enabled,
        scheduleId,
      ]);
    }
  }

  // --- visual editor layout ---

  async getLayout(workflowId: string): Promise<LayoutMap | null> {
    const rows = await this.query(
      "SELECT layout FROM workflow_layouts WHERE workflow_id = ?",
      [workflowId]
    );
    const raw = rows[0]?.["layout"];
    if (typeof raw !== "string") return null;
    try {
      return parseLayout(JSON.parse(raw) as unknown);
    } catch {
      return null;
    }
  }

  async saveLayout(workflowId: string, layout: LayoutMap): Promise<void> {
    await this.execute(
      `INSERT INTO workflow_layouts (workflow_id, layout, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(workflow_id) DO UPDATE SET
         layout = excluded.layout,
         updated_at = excluded.updated_at`,
      [workflowId, safeStringify(layout), new Date().toISOString()]
    );
  }
}
