import { randomUUID } from "node:crypto";

/** Generate a fresh id for workflows, revisions and runs. */
export function newId(): string {
  return randomUUID();
}
