/**
 * Strict validation of untrusted JSON into internal types. No `any`: every
 * value enters as `unknown` and is narrowed with runtime guards.
 */

import {
  CONDITION_OPS,
  HTTP_METHODS,
  BODYLESS_METHODS,
  MAX_CONDITION_DEPTH,
  MAX_DEFINITION_CHARS,
  MAX_EVERY_MINUTES,
  MAX_HEADERS,
  MAX_HEADER_VALUE_CHARS,
  MAX_HTTP_BODY_CHARS,
  MAX_INPUT_CHARS,
  MAX_NODES,
  MAX_TIMEOUT_MS,
  MIN_EVERY_MINUTES,
  NODE_ID_PATTERN,
  REF_PATTERN,
  type ConditionNode,
  type Definition,
  type Node,
  type Operand,
  type ScheduleSpec,
} from "./schema";
import { ValidationError } from "./errors";
import { parseCronExpression } from "./cron";
import { safeStringify } from "./stringify";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fail(message: string): never {
  throw new ValidationError(message);
}

function expectString(value: unknown, field: string): string {
  if (typeof value !== "string") fail(`${field} must be a string`);
  return value;
}

function validateNodeId(id: unknown, seen: Set<string>): string {
  const idStr = expectString(id, "node.id");
  if (!NODE_ID_PATTERN.test(idStr)) {
    fail(`node.id ${JSON.stringify(idStr)} must match ${NODE_ID_PATTERN}`);
  }
  if (seen.has(idStr)) fail(`duplicate node.id: ${idStr}`);
  seen.add(idStr);
  return idStr;
}

/**
 * Strict schedule-spec validation: exactly one of `every` (integer minutes,
 * 1..525600) or `cron` (5-field, minute granularity, UTC). Every failure
 * names the offending field and the accepted range.
 */
export function validateScheduleSpec(value: unknown): ScheduleSpec {
  if (!isRecord(value)) fail("schedule trigger requires spec: {every} or {cron}");
  const hasEvery = value["every"] !== undefined;
  const hasCron = value["cron"] !== undefined;
  if (hasEvery && hasCron) {
    fail("schedule trigger spec must have exactly one of `every` or `cron`, not both");
  }
  if (!hasEvery && !hasCron) {
    fail("schedule trigger spec must have exactly one of `every` or `cron`");
  }
  const spec: ScheduleSpec = {};
  if (hasEvery) {
    const every = value["every"];
    if (typeof every !== "number" || !Number.isInteger(every)) {
      fail("schedule spec.every must be an integer number of minutes");
    }
    if (every < MIN_EVERY_MINUTES || every > MAX_EVERY_MINUTES) {
      fail(`schedule spec.every must be between ${MIN_EVERY_MINUTES} and ${MAX_EVERY_MINUTES} minutes, got ${every}`);
    }
    spec.every = every;
  }
  if (hasCron) {
    const cron = value["cron"];
    if (typeof cron !== "string") fail("schedule spec.cron must be a string");
    // parseCronExpression throws a specific ValidationError.
    parseCronExpression(cron);
    spec.cron = cron;
  }
  return spec;
}

function validateOperand(value: unknown, field: string): Operand {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    if (typeof value === "string" && value.length > 10_000) {
      fail(`${field} string operand is too long`);
    }
    return value;
  }
  fail(`${field} must be a string, number, boolean or null`);
}

function validateNode(value: unknown, seenIds: Set<string>, depth: number): Node {
  if (depth > MAX_CONDITION_DEPTH) {
    fail(`definition nesting is deeper than ${MAX_CONDITION_DEPTH} levels`);
  }
  if (!isRecord(value)) fail("each node must be a JSON object");
  const type = value["type"];
  if (typeof type !== "string") fail("node.type must be a string");

  if (type === "trigger") {
    const trigger = value["trigger"];
    if (trigger !== "webhook" && trigger !== "manual" && trigger !== "schedule") {
      fail('trigger node requires trigger: "webhook" | "manual" | "schedule"');
    }
    const node: Node = { type: "trigger", trigger };
    if (trigger === "schedule") {
      if (value["spec"] === undefined) {
        fail("schedule trigger requires a spec: {every} or {cron}");
      }
      node.spec = validateScheduleSpec(value["spec"]);
    } else if (value["spec"] !== undefined) {
      fail(`trigger ${JSON.stringify(trigger)} does not take a spec (schedule triggers only)`);
    }
    if (value["id"] !== undefined) node.id = validateNodeId(value["id"], seenIds);
    return node;
  }

  if (type === "http.request") {
    const url = expectString(value["url"], "http.request url");
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(url);
    } catch {
      fail(`http.request url is not a valid URL: ${JSON.stringify(url)}`);
    }
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      fail(`http.request url must use http or https, got ${parsedUrl.protocol}`);
    }
    const node: Node = { type: "http.request", url };
    if (value["method"] !== undefined) {
      const method = expectString(value["method"], "http.request method");
      if (!HTTP_METHODS.includes(method)) {
        fail(`http.request method ${method} is not supported`);
      }
      node.method = method;
    }
    const effectiveMethod = node.method ?? "GET";
    if (value["headers"] !== undefined) {
      if (!isRecord(value["headers"])) fail("http.request headers must be an object");
      const entries = Object.entries(value["headers"]);
      if (entries.length > MAX_HEADERS) {
        fail(`http.request headers exceed ${MAX_HEADERS} entries`);
      }
      const headers: Record<string, string> = {};
      for (const [key, headerValue] of entries) {
        if (key === "" || key.length > 256) fail("http.request header names must be 1-256 chars");
        const headerStr = expectString(headerValue, `http.request header ${key}`);
        if (headerStr.length > MAX_HEADER_VALUE_CHARS) {
          fail(`http.request header ${key} value is too long`);
        }
        headers[key] = headerStr;
      }
      node.headers = headers;
    }
    if (value["body"] !== undefined) {
      if (BODYLESS_METHODS.includes(effectiveMethod)) {
        fail(`http.request body is not allowed for ${effectiveMethod}`);
      }
      const body = expectString(value["body"], "http.request body");
      if (body.length > MAX_HTTP_BODY_CHARS) fail("http.request body is too large");
      node.body = body;
    }
    if (value["timeout_ms"] !== undefined) {
      const timeout = value["timeout_ms"];
      if (typeof timeout !== "number" || !Number.isInteger(timeout) || timeout < 1 || timeout > MAX_TIMEOUT_MS) {
        fail(`http.request timeout_ms must be an integer between 1 and ${MAX_TIMEOUT_MS}`);
      }
      node.timeout_ms = timeout;
    }
    if (value["id"] !== undefined) node.id = validateNodeId(value["id"], seenIds);
    return node;
  }

  if (type === "transform") {
    const template = expectString(value["template"], "transform template");
    if (template.length > MAX_DEFINITION_CHARS) fail("transform template is too large");
    const node: Node = { type: "transform", template };
    if (value["id"] !== undefined) node.id = validateNodeId(value["id"], seenIds);
    return node;
  }

  if (type === "condition") {
    if (!CONDITION_OPS.includes(value["op"] as never)) {
      fail(`condition op must be one of: ${CONDITION_OPS.join(", ")}`);
    }
    const op = value["op"] as (typeof CONDITION_OPS)[number];
    const left = validateOperand(value["left"], "condition left");
    if (op === "exists") {
      if (typeof left !== "string" || !REF_PATTERN.test(left)) {
        fail(`condition op "exists" requires a {{path}} reference as left operand`);
      }
    }
    const right = validateOperand(value["right"], "condition right");
    const thenNodes = validateNodes(value["then"], "condition then", seenIds, depth + 1);
    const elseNodes = validateNodes(value["else"], "condition else", seenIds, depth + 1);
    const node: ConditionNode = { type: "condition", left, op, right, then: thenNodes, else: elseNodes };
    if (value["id"] !== undefined) node.id = validateNodeId(value["id"], seenIds);
    return node;
  }

  fail(`unknown node type: ${JSON.stringify(type)}`);
}

function validateNodes(
  value: unknown,
  field: string,
  seenIds: Set<string>,
  depth: number
): Node[] {
  if (!Array.isArray(value)) fail(`${field} must be an array of nodes`);
  return value.map((node) => validateNode(node, seenIds, depth));
}

/**
 * Parse and validate a definition. Enforces: nodes array, 1..MAX_NODES nodes,
 * exactly one trigger node and it must be first.
 */
export function parseDefinition(value: unknown): Definition {
  if (!isRecord(value)) fail("definition must be a JSON object");
  if (safeStringify(value).length > MAX_DEFINITION_CHARS) {
    fail(`definition is larger than ${MAX_DEFINITION_CHARS} chars`);
  }
  if (!Array.isArray(value["nodes"])) fail("definition.nodes must be an array");
  if (value["nodes"].length === 0) fail("definition.nodes must not be empty");
  if (value["nodes"].length > MAX_NODES) {
    fail(`definition has more than ${MAX_NODES} nodes`);
  }
  const seenIds = new Set<string>();
  const nodes = value["nodes"].map((node) => validateNode(node, seenIds, 0));
  if (nodes[0]?.type !== "trigger") {
    fail("definition.nodes must start with a trigger node");
  }
  for (let i = 1; i < nodes.length; i++) {
    if (nodes[i]?.type === "trigger") {
      fail("definition must contain exactly one trigger node, as the first node");
    }
  }
  return { nodes };
}

/**
 * Convert the interactive builder's wire shape
 * `{trigger: TriggerNode, steps: Node[]}` into the canonical `{nodes: [...]}`.
 * The trigger becomes the first node; steps follow in order. Validation still
 * runs through parseDefinition, so the builder cannot deploy anything the
 * JSON path cannot.
 */
export function normalizeBuilderDefinition(value: unknown): Definition {
  if (!isRecord(value)) fail("definition must be a JSON object");
  if (value["nodes"] !== undefined) {
    // Canonical shape — validate as usual.
    return parseDefinition(value);
  }
  if (value["trigger"] === undefined && value["steps"] === undefined) {
    fail("definition must have either a nodes array, or trigger + steps (builder form)");
  }
  const steps = value["steps"] ?? [];
  if (!Array.isArray(steps)) fail("definition.steps must be an array of steps");
  return parseDefinition({ nodes: [value["trigger"], ...steps] });
}

export interface CreateWorkflowBody {
  name: string;
  definition: Definition | null;
  note: string | null;
}

export function parseCreateWorkflowBody(value: unknown): CreateWorkflowBody {
  if (!isRecord(value)) fail("request body must be a JSON object");
  const name = expectString(value["name"], "name").trim();
  if (name === "") fail("name must not be empty");
  if (name.length > 200) fail("name must be at most 200 chars");
  let definition: Definition | null = null;
  if (value["definition"] !== undefined && value["definition"] !== null) {
    // Accepts both {nodes: [...]} and the builder shape {trigger, steps}.
    definition = normalizeBuilderDefinition(value["definition"]);
  }
  let note: string | null = null;
  if (typeof value["note"] === "string") {
    note = value["note"].slice(0, 500);
  }
  return { name, definition, note };
}

export interface CreateRevisionBody {
  definition: Definition;
  note: string | null;
}

export function parseCreateRevisionBody(value: unknown): CreateRevisionBody {
  if (!isRecord(value)) fail("request body must be a JSON object");
  const definition = parseDefinition(value["definition"]);
  let note: string | null = null;
  if (typeof value["note"] === "string") {
    note = value["note"].slice(0, 500);
  }
  return { definition, note };
}

export interface CreateRunBody {
  input: unknown;
  revision_id: string | null;
}

export function parseCreateRunBody(value: unknown): CreateRunBody {
  if (!isRecord(value)) fail("request body must be a JSON object");
  let input: unknown = null;
  if (value["input"] !== undefined) {
    input = value["input"];
    if (safeStringify(input).length > MAX_INPUT_CHARS) {
      fail(`input is larger than ${MAX_INPUT_CHARS} chars`);
    }
  }
  let revisionId: string | null = null;
  if (value["revision_id"] !== undefined && value["revision_id"] !== null) {
    revisionId = expectString(value["revision_id"], "revision_id");
  }
  return { input, revision_id: revisionId };
}
