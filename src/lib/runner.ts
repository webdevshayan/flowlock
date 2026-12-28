/**
 * Shared run execution used by POST /api/workflows/{id}/runs and
 * POST /api/hooks/{workflowId}: resolve the revision, record a queued run,
 * execute the engine synchronously, then persist the final state.
 */

import { maxSteps, stepTimeoutMs } from "./config";
import { runDefinition } from "./engine";
import { NotFoundError } from "./errors";
import { getStore } from "./storage";
import type { RunRecord } from "./store/types";

export async function executeRun(
  workflowId: string,
  revisionId: string,
  input: unknown
): Promise<RunRecord> {
  const store = getStore();
  const run = await store.createRun(workflowId, revisionId, input);
  const startedAt = new Date().toISOString();
  const revision = await store.getRevision(revisionId);
  if (revision === null) {
    throw new NotFoundError(`revision ${revisionId} disappeared while starting the run`);
  }
  const result = await runDefinition(revision.definition, input, {
    maxSteps: maxSteps(),
    stepTimeoutMs: stepTimeoutMs(),
  });
  const finishedAt = new Date().toISOString();
  const finished = await store.finishRun(run.id, {
    status: result.status,
    steps: result.steps,
    error: result.error,
    started_at: startedAt,
    finished_at: finishedAt,
  });
  return finished ?? run;
}
