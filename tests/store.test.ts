import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { JsonlStore } from "@/lib/store/jsonl";
import { MIGRATION_STATEMENTS } from "@/lib/store/migrations";
import type { Definition } from "@/lib/schema";

function scratchDir(): string {
  return mkdtempSync(path.join(tmpdir(), "flowlock-store-"));
}

const simpleDefinition: Definition = {
  nodes: [
    { type: "trigger", trigger: "manual" },
    { type: "transform", template: "hello {{input.name}}" },
  ],
};

const webhookDefinition: Definition = {
  nodes: [
    { type: "trigger", trigger: "webhook" },
    { type: "transform", template: "hook" },
  ],
};

describe("JsonlStore", () => {
  it("creates workflows, appends revisions with incrementing rev numbers", async () => {
    const store = new JsonlStore(path.join(scratchDir(), "store.jsonl"));
    await store.init();
    const workflow = await store.createWorkflow("first", null);
    const rev1 = await store.createRevision(workflow.id, simpleDefinition, "initial");
    const rev2 = await store.createRevision(workflow.id, webhookDefinition, null);
    expect(rev1.rev).toBe(1);
    expect(rev2.rev).toBe(2);
    const revisions = await store.listRevisions(workflow.id);
    expect(revisions.map((r) => r.rev)).toEqual([1, 2]);
    const latest = await store.getLatestRevision(workflow.id);
    expect(latest?.id).toBe(rev2.id);
    expect(store.mode).toBe("jsonl");
  });

  it("persists across store instances (file reload, last-wins for run updates)", async () => {
    const filePath = path.join(scratchDir(), "store.jsonl");
    const store1 = new JsonlStore(filePath);
    await store1.init();
    const workflow = await store1.createWorkflow("persist me", null);
    const revision = await store1.createRevision(workflow.id, simpleDefinition, null);
    const run = await store1.createRun(workflow.id, revision.id, { name: "shayan" });
    expect(run.status).toBe("queued");
    expect(run.started_at).toBeNull();

    const finished = await store1.finishRun(run.id, {
      status: "success",
      steps: [
        { index: 0, type: "trigger", ok: true, ms: 1, output_preview: '{"name":"shayan"}' },
        { index: 1, type: "transform", ok: true, ms: 2, output_preview: '"hello shayan"' },
      ],
      error: null,
      started_at: "2026-01-01T00:00:00.000Z",
      finished_at: "2026-01-01T00:00:01.000Z",
    });
    expect(finished?.status).toBe("success");
    expect(finished?.steps).toHaveLength(2);

    // A fresh instance reads the same file: run finished state must win.
    const store2 = new JsonlStore(filePath);
    await store2.init();
    const loadedWorkflow = await store2.getWorkflow(workflow.id);
    expect(loadedWorkflow?.name).toBe("persist me");
    const loadedRun = await store2.getRun(run.id);
    expect(loadedRun?.status).toBe("success");
    expect(loadedRun?.steps).toHaveLength(2);
    expect(loadedRun?.started_at).toBe("2026-01-01T00:00:00.000Z");
    const latest = await store2.getLatestRevision(workflow.id);
    expect(latest?.definition).toEqual(simpleDefinition);
  });

  it("lists runs newest first and filters by pinned revision", async () => {
    const store = new JsonlStore(path.join(scratchDir(), "store.jsonl"));
    await store.init();
    const workflow = await store.createWorkflow("runs", null);
    const revA = await store.createRevision(workflow.id, simpleDefinition, "a");
    const revB = await store.createRevision(workflow.id, simpleDefinition, "b");
    const runA = await store.createRun(workflow.id, revA.id, {});
    const runB = await store.createRun(workflow.id, revB.id, {});
    await store.finishRun(runA.id, {
      status: "failed",
      steps: [],
      error: "boom",
      started_at: "2026-01-01T00:00:00.000Z",
      finished_at: "2026-01-01T00:00:02.000Z",
    });
    await store.finishRun(runB.id, {
      status: "success",
      steps: [],
      error: null,
      started_at: "2026-01-01T00:00:01.000Z",
      finished_at: "2026-01-01T00:00:03.000Z",
    });
    const all = await store.listRuns(workflow.id);
    expect(all.map((r) => r.id)).toEqual([runB.id, runA.id]);
    const pinned = await store.listRuns(workflow.id, revA.id);
    expect(pinned.map((r) => r.id)).toEqual([runA.id]);
    expect(pinned[0]?.status).toBe("failed");
  });

  it("returns null for unknown records and exposes revision counts", async () => {
    const store = new JsonlStore(path.join(scratchDir(), "store.jsonl"));
    await store.init();
    const workflow = await store.createWorkflow("counts", null);
    await store.createRevision(workflow.id, simpleDefinition, null);
    await store.createRevision(workflow.id, simpleDefinition, null);
    const counts = await store.revisionCounts();
    expect(counts[workflow.id]).toBe(2);
    expect(await store.getWorkflow("missing")).toBeNull();
    expect(await store.getRun("missing")).toBeNull();
    expect(await store.getLatestRevision("missing")).toBeNull();
    expect(await store.finishRun("missing", {
      status: "success",
      steps: [],
      error: null,
      started_at: "x",
      finished_at: "y",
    })).toBeNull();
  });
});

describe("migration SQL against real SQLite (node:sqlite)", () => {
  function freshDb(): DatabaseSync {
    const db = new DatabaseSync(":memory:");
    for (const statement of MIGRATION_STATEMENTS) {
      db.exec(statement);
    }
    return db;
  }

  it("creates the six tables with exactly the specified columns", () => {
    const db = freshDb();
    const columns = (table: string): string[] =>
      (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
        (row) => row.name
      );
    expect(columns("workflows")).toEqual(["id", "name", "created_at", "user_id"]);
    expect(columns("revisions")).toEqual(["id", "workflow_id", "rev", "definition", "note", "created_at"]);
    expect(columns("runs")).toEqual([
      "id",
      "workflow_id",
      "revision_id",
      "status",
      "input",
      "steps",
      "error",
      "started_at",
      "finished_at",
    ]);
    expect(columns("users")).toEqual(["id", "email", "password_hash", "role", "created_at"]);
    expect(columns("sessions")).toEqual(["id", "user_id", "token_hash", "expires_at", "created_at"]);
    expect(columns("schedules")).toEqual([
      "id",
      "workflow_id",
      "revision_id",
      "spec",
      "next_run_at",
      "last_run_at",
      "enabled",
    ]);
  });

  it("is idempotent (safe to run twice)", () => {
    const db = freshDb();
    for (const statement of MIGRATION_STATEMENTS) {
      expect(() => db.exec(statement)).not.toThrow();
    }
  });

  it("RAISE(ABORT) on UPDATE of revisions", () => {
    const db = freshDb();
    db.prepare("INSERT INTO workflows (id, name, created_at) VALUES (?, ?, ?)").run(
      "wf-1",
      "test",
      "2026-01-01T00:00:00.000Z"
    );
    db.prepare(
      "INSERT INTO revisions (id, workflow_id, rev, definition, note, created_at) VALUES (?, ?, ?, ?, ?, ?)"
    ).run("rev-1", "wf-1", 1, "{}", null, "2026-01-01T00:00:00.000Z");

    let message = "";
    try {
      db.exec("UPDATE revisions SET note = 'tampered'");
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toMatch(/revisions are append-only: UPDATE is not permitted/);
    const note = (db.prepare("SELECT note FROM revisions WHERE id = ?").get("rev-1") as { note: string | null }).note;
    expect(note).toBeNull();
  });

  it("RAISE(ABORT) on DELETE of revisions", () => {
    const db = freshDb();
    db.prepare("INSERT INTO workflows (id, name, created_at) VALUES (?, ?, ?)").run(
      "wf-1",
      "test",
      "2026-01-01T00:00:00.000Z"
    );
    db.prepare(
      "INSERT INTO revisions (id, workflow_id, rev, definition, note, created_at) VALUES (?, ?, ?, ?, ?, ?)"
    ).run("rev-1", "wf-1", 1, "{}", "keep me", "2026-01-01T00:00:00.000Z");

    let message = "";
    try {
      db.exec("DELETE FROM revisions");
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toMatch(/revisions are append-only: DELETE is not permitted/);
    const count = (db.prepare("SELECT COUNT(*) AS n FROM revisions").get() as { n: number }).n;
    expect(count).toBe(1);
  });

  it("allows INSERT of revisions and UPDATE of runs (only revisions are frozen)", () => {
    const db = freshDb();
    db.prepare("INSERT INTO workflows (id, name, created_at) VALUES (?, ?, ?)").run(
      "wf-1",
      "test",
      "2026-01-01T00:00:00.000Z"
    );
    expect(() =>
      db.prepare(
        "INSERT INTO revisions (id, workflow_id, rev, definition, note, created_at) VALUES (?, ?, ?, ?, ?, ?)"
      ).run("rev-1", "wf-1", 1, "{}", null, "2026-01-01T00:00:00.000Z")
    ).not.toThrow();
    db.prepare(
      "INSERT INTO runs (id, workflow_id, revision_id, status, input, steps, error, started_at, finished_at) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL)"
    ).run("run-1", "wf-1", "rev-1", "queued", "{}", "[]");
    expect(() =>
      db.prepare("UPDATE runs SET status = ?, started_at = ?, finished_at = ? WHERE id = ?").run(
        "success",
        "2026-01-01T00:00:00.000Z",
        "2026-01-01T00:00:01.000Z",
        "run-1"
      )
    ).not.toThrow();
    const status = (db.prepare("SELECT status FROM runs WHERE id = ?").get("run-1") as { status: string }).status;
    expect(status).toBe("success");
  });

  it("enforces one revision number per workflow via the UNIQUE index", () => {
    const db = freshDb();
    db.prepare("INSERT INTO workflows (id, name, created_at) VALUES (?, ?, ?)").run("wf-1", "t", "x");
    const insert = db.prepare(
      "INSERT INTO revisions (id, workflow_id, rev, definition, note, created_at) VALUES (?, ?, ?, ?, ?, ?)"
    );
    insert.run("rev-1", "wf-1", 1, "{}", null, "x");
    expect(() => insert.run("rev-2", "wf-1", 1, "{}", null, "x")).toThrowError(/UNIQUE/);
    expect(() => insert.run("rev-2", "wf-1", 2, "{}", null, "x")).not.toThrow();
  });

  it("migrations/001_init.sql stays in sync with the statement array", () => {
    const sqlFile = readFileSync(
      path.join(process.cwd(), "migrations", "001_init.sql"),
      "utf8"
    );
    for (const statement of MIGRATION_STATEMENTS) {
      expect(sqlFile).toContain(statement);
    }
  });
});
