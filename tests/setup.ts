/**
 * Vitest setup: runs before every test file's imports so route handlers that
 * call getStore() see a temp JSONL store instead of real config.
 */

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const scratch = mkdtempSync(path.join(tmpdir(), "flowlock-test-"));
process.env["DEV_STORE_PATH"] = path.join(scratch, "store.jsonl");
delete process.env["TURSO_DATABASE_URL"];
delete process.env["TURSO_AUTH_TOKEN"];

export const TEST_SCRATCH_DIR = scratch;
