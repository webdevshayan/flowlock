/**
 * Visual editor graph model. The editor works on a React Flow graph
 * (nodes with x/y positions + edges); flowlock executes a canonical nested
 * Definition. This module is the strict bridge in both directions:
 *
 * - graphToDefinition: compile a draggable graph into {nodes: [...]} with the
 *   same guarantees as parseDefinition (one trigger first, chains, nested
 *   condition branches) — plus stable node ids so templates can reference
 *   step outputs as {{outputs.http_1.body_json.x}}.
 * - definitionToGraph: decompile any valid definition back into a graph with
 *   an automatic top-to-bottom layout, so JSON-deployed revisions open in the
 *   editor too.
 * - executionOrderNodeIds: the exact order the engine appends step-log
 *   entries, used to pin run status badges onto canvas nodes.
 *
 * Pure module: no store access, no environment reads. Compilation rules are
 * deliberately stricter than the JSON path (no fan-in merges) because the
 * graph model is a visual chain, not a mesh.
 */

import {
  BODYLESS_METHODS,
  CONDITION_OPS,
  HTTP_METHODS,
  MAX_EVERY_MINUTES,
  MIN_EVERY_MINUTES,
  NODE_ID_PATTERN,
  REF_PATTERN,
  type ConditionOp,
  type Definition,
  type Node,
  type Operand,
  type TriggerKind,
  type TriggerNode,
} from "./schema";
import { parseCronExpression } from "./cron";
import { ValidationError } from "./errors";

// --- graph model ------------------------------------------------------------

/** Every draggable node kind. Trigger kinds map onto TriggerKind directly. */
export type GraphNodeKind =
  | TriggerKind // "webhook" | "manual" | "schedule"
  | "http"
  | "transform"
  | "condition";

export interface GraphNodeSpec {
  id: string;
  kind: GraphNodeKind;
  /** UI config values, all strings in the drawer; compiled per kind. */
  config: Record<string, string>;
}

export interface GraphEdgeSpec {
  source: string;
  target: string;
  /** Only condition nodes branch: "then" | "else". */
  sourceHandle?: string;
}

export interface GraphPosition {
  x: number;
  y: number;
}

export type LayoutMap = Record<string, GraphPosition>;

export interface CompiledGraph {
  definition: Definition;
  /** Graph node id -> node title for error/badge display. */
  labels: Record<string, string>;
}

export const GRAPH_NODE_KINDS: readonly GraphNodeKind[] = [
  "webhook",
  "manual",
  "schedule",
  "http",
  "transform",
  "condition",
] as const;

export function isGraphNodeKind(value: unknown): value is GraphNodeKind {
  return typeof value === "string" && (GRAPH_NODE_KINDS as readonly string[]).includes(value);
}

export function isTriggerKind(kind: GraphNodeKind): boolean {
  return kind === "webhook" || kind === "manual" || kind === "schedule";
}

// --- shared validation helpers ---------------------------------------------

function fail(message: string): never {
  throw new ValidationError(message);
}

function assertId(id: string, where: string): string {
  if (!NODE_ID_PATTERN.test(id)) {
    fail(`${where} ${JSON.stringify(id)} must match ${NODE_ID_PATTERN}`);
  }
  return id;
}

function parseHttpUrl(raw: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    fail(`http.request url is not a valid URL: ${JSON.stringify(raw)}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    fail(`http.request url must use http or https, got ${parsed.protocol}`);
  }
  return parsed;
}

function parseHeadersJson(raw: string): Record<string, string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    fail("headers must be a JSON object, e.g. {\"content-type\": \"application/json\"}");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    fail("headers must be a JSON object, e.g. {\"content-type\": \"application/json\"}");
  }
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (key === "" || key.length > 256) fail("header names must be 1-256 chars");
    if (typeof value !== "string") fail(`header ${key} value must be a string`);
    if (value.length > 4096) fail(`header ${key} value is too long`);
    headers[key] = value;
  }
  return headers;
}

/**
 * Editor operand coercion: "42" becomes the number 42, "true"/"false"
 * become booleans, empty becomes null, anything else stays a string
 * (including {{path}} references).
 */
export function coerceOperand(raw: string): Operand {
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isFinite(num)) return num;
  }
  return raw;
}

function buildScheduleSpec(config: Record<string, string>): { every?: number; cron?: string } {
  const everyRaw = (config["every"] ?? "").trim();
  const cronRaw = (config["cron"] ?? "").trim();
  if (everyRaw !== "" && cronRaw !== "") {
    fail("schedule trigger must set exactly one of: interval minutes or cron expression");
  }
  if (everyRaw === "" && cronRaw === "") {
    fail("schedule trigger needs an interval in minutes or a cron expression");
  }
  if (everyRaw !== "") {
    const every = Number(everyRaw);
    if (!Number.isInteger(every)) {
      fail(`schedule interval must be a whole number of minutes, got ${JSON.stringify(everyRaw)}`);
    }
    if (every < MIN_EVERY_MINUTES || every > MAX_EVERY_MINUTES) {
      fail(`schedule interval must be between ${MIN_EVERY_MINUTES} and ${MAX_EVERY_MINUTES} minutes`);
    }
    return { every };
  }
  // parseCronExpression throws a specific ValidationError on bad input.
  parseCronExpression(cronRaw);
  return { cron: cronRaw };
}

/** Compile one non-graph node from its drawer config (server-equivalent rules). */
function buildStepNode(spec: GraphNodeSpec): Node {
  switch (spec.kind) {
    case "http": {
      const url = (spec.config["url"] ?? "").trim();
      if (url === "") fail("http.request node needs a URL");
      const method = (spec.config["method"] ?? "GET").trim().toUpperCase() || "GET";
      if (!HTTP_METHODS.includes(method)) {
        fail(`http.request method ${method} is not supported`);
      }
      const node: Node = { type: "http.request", url, method, id: spec.id };
      parseHttpUrl(url);
      const headersRaw = (spec.config["headers"] ?? "").trim();
      if (headersRaw !== "") {
        node.headers = parseHeadersJson(headersRaw);
      }
      const body = (spec.config["body"] ?? "").trim();
      if (body !== "") {
        if (BODYLESS_METHODS.includes(method)) {
          fail(`http.request body is not allowed for ${method} requests`);
        }
        if (body.length > 100_000) fail("http.request body is too large");
        node.body = body;
      }
      const timeoutRaw = (spec.config["timeout_ms"] ?? "").trim();
      if (timeoutRaw !== "") {
        const timeout = Number(timeoutRaw);
        if (!Number.isInteger(timeout) || timeout < 1 || timeout > 60_000) {
          fail("http.request timeout must be a whole number of ms between 1 and 60000");
        }
        node.timeout_ms = timeout;
      }
      return node;
    }
    case "transform": {
      const template = spec.config["template"] ?? "";
      if (template.trim() === "") fail("transform node needs a template");
      return { type: "transform", template, id: spec.id };
    }
    case "condition": {
      const op = (spec.config["op"] ?? "").trim() as ConditionOp;
      if (!CONDITION_OPS.includes(op)) {
        fail(`condition op must be one of: ${CONDITION_OPS.join(", ")}`);
      }
      const left = coerceOperand(spec.config["left"] ?? "");
      const right = coerceOperand(spec.config["right"] ?? "");
      if (op === "exists" && (typeof left !== "string" || !REF_PATTERN.test(left))) {
        fail(`condition op "exists" requires a {{path}} reference as the left value`);
      }
      if (op !== "exists" && left === null) {
        fail(`condition needs a left value`);
      }
      if (op !== "exists" && right === null) {
        fail(`condition needs a right value`);
      }
      return { type: "condition", left, op, right, then: [], else: [], id: spec.id };
    }
    default:
      fail(`node kind ${JSON.stringify(spec.kind)} is not a step`);
  }
}

function buildTriggerNode(spec: GraphNodeSpec): Node {
  const kind = spec.kind;
  if (kind !== "webhook" && kind !== "manual" && kind !== "schedule") {
    fail(`trigger node kind expected, got ${JSON.stringify(kind)}`);
  }
  const node: TriggerNode = { type: "trigger", trigger: kind };
  if (kind === "schedule") {
    node.spec = buildScheduleSpec(spec.config);
  }
  node.id = spec.id;
  return node;
}

// --- graph -> definition ----------------------------------------------------

interface Adjacency {
  outgoing: Map<string, GraphEdgeSpec[]>;
  incomingCount: Map<string, number>;
}

function buildAdjacency(
  nodes: GraphNodeSpec[],
  edges: GraphEdgeSpec[]
): Adjacency {
  const ids = new Set(nodes.map((node) => node.id));
  const outgoing = new Map<string, GraphEdgeSpec[]>();
  const incomingCount = new Map<string, number>();
  for (const node of nodes) {
    outgoing.set(node.id, []);
    incomingCount.set(node.id, 0);
  }
  for (const edge of edges) {
    if (!ids.has(edge.source)) {
      fail(`edge starts at unknown node ${JSON.stringify(edge.source)}`);
    }
    if (!ids.has(edge.target)) {
      fail(`edge ends at unknown node ${JSON.stringify(edge.target)}`);
    }
    if (edge.source === edge.target) {
      fail("a node cannot connect to itself");
    }
    outgoing.get(edge.source)?.push(edge);
    incomingCount.set(edge.target, (incomingCount.get(edge.target) ?? 0) + 1);
  }
  return { outgoing, incomingCount };
}

function assertAcyclic(
  adjacency: Adjacency,
  labels: Record<string, string>
): void {
  const state = new Map<string, "visiting" | "done">();
  const visit = (id: string, path: string[]): void => {
    const nodeState = state.get(id);
    if (nodeState === "done") return;
    if (nodeState === "visiting") {
      const cycle = [...path.slice(path.indexOf(id)), id]
        .map((step) => labels[step] ?? step)
        .join(" -> ");
      fail(`workflow graph must not contain loops: ${cycle}`);
    }
    state.set(id, "visiting");
    for (const edge of adjacency.outgoing.get(id) ?? []) {
      visit(edge.target, [...path, id]);
    }
    state.set(id, "done");
  };
  // Walk from every node so loops disconnected from the trigger are caught
  // with a loop error instead of a vaguer reachability error.
  for (const id of adjacency.outgoing.keys()) {
    visit(id, []);
  }
}

/**
 * Compile the editor graph into a canonical Definition.
 *
 * Rules (each failure is a specific, actionable ValidationError):
 * - exactly one trigger node (webhook | manual | schedule), no incoming edges
 * - every other node has exactly one incoming edge (no merging branches)
 * - non-condition nodes have at most one outgoing edge
 * - condition nodes have exactly two outgoing edges: one "then", one "else"
 * - the graph is acyclic and every non-trigger node is reachable from the
 *   trigger
 */
export function graphToDefinition(
  nodes: GraphNodeSpec[],
  edges: GraphEdgeSpec[]
): CompiledGraph {
  if (nodes.length === 0) {
    fail("the canvas is empty — drag a trigger node in to start");
  }
  const seenIds = new Set<string>();
  for (const node of nodes) {
    assertId(node.id, "node id");
    if (seenIds.has(node.id)) fail(`duplicate node id: ${node.id}`);
    seenIds.add(node.id);
  }

  const triggers = nodes.filter((node) => isTriggerKind(node.kind));
  if (triggers.length === 0) {
    fail("add exactly one trigger node (webhook, manual or schedule) to start the workflow");
  }
  if (triggers.length > 1) {
    fail(`a workflow has exactly one trigger node, found ${triggers.length}`);
  }
  const trigger = triggers[0] as GraphNodeSpec;

  const adjacency = buildAdjacency(nodes, edges);

  if ((adjacency.incomingCount.get(trigger.id) ?? 0) > 0) {
    fail("the trigger node cannot receive connections — connect steps after it instead");
  }

  for (const node of nodes) {
    if (isTriggerKind(node.kind)) continue;
    const incoming = adjacency.incomingCount.get(node.id) ?? 0;
    if (incoming !== 1) {
      fail(
        incoming === 0
          ? `step ${JSON.stringify(node.id)} is not connected — every step needs exactly one incoming connection`
          : `step ${JSON.stringify(node.id)} receives ${incoming} connections — merging branches is not supported (fan-in)`
      );
    }
    const outgoing = adjacency.outgoing.get(node.id) ?? [];
    if (node.kind === "condition") {
      const thenCount = outgoing.filter((edge) => edge.sourceHandle === "then").length;
      const elseCount = outgoing.filter((edge) => edge.sourceHandle === "else").length;
      const unlabelled = outgoing.length - thenCount - elseCount;
      if (outgoing.length !== 2 || thenCount !== 1 || elseCount !== 1 || unlabelled !== 0) {
        fail(
          `condition ${JSON.stringify(node.id)} needs exactly two outgoing connections: one from the "then" handle and one from "else"`
        );
      }
    } else if (outgoing.length > 1) {
      fail(`step ${JSON.stringify(node.id)} fans out to ${outgoing.length} nodes — only condition nodes branch`);
    }
  }

  const labels: Record<string, string> = {};
  for (const node of nodes) {
    labels[node.id] = node.id;
  }

  assertAcyclic(adjacency, labels);

  // Reachability: every non-trigger node must be visited by the chain walk.
  const reachable = new Set<string>();
  const collect = (id: string): void => {
    if (reachable.has(id)) return;
    reachable.add(id);
    for (const edge of adjacency.outgoing.get(id) ?? []) collect(edge.target);
  };
  collect(trigger.id);
  const orphan = nodes.find((node) => !isTriggerKind(node.kind) && !reachable.has(node.id));
  if (orphan !== undefined) {
    fail(`step ${JSON.stringify(orphan.id)} is not reachable from the trigger`);
  }

  // DFS compile: trigger first, then follow the single chain; condition
  // branches compile recursively into then/else arrays.
  const compiledSteps = new Set<string>();
  const compileChain = (nodeId: string): Node[] => {
    const chain: Node[] = [];
    let current: string | undefined = nodeId;
    while (current !== undefined) {
      if (compiledSteps.has(current)) {
        fail(`step ${JSON.stringify(current)} appears twice in the flow — check the connections`);
      }
      compiledSteps.add(current);
      const spec = nodes.find((node) => node.id === current);
      if (spec === undefined) break;
      let compiled: Node;
      if (isTriggerKind(spec.kind)) {
        compiled = buildTriggerNode(spec);
      } else {
        compiled = buildStepNode(spec);
        if (compiled.type === "condition") {
          const outgoing = adjacency.outgoing.get(spec.id) ?? [];
          const thenEdge = outgoing.find((edge) => edge.sourceHandle === "then");
          const elseEdge = outgoing.find((edge) => edge.sourceHandle === "else");
          compiled.then = thenEdge !== undefined ? compileChain(thenEdge.target) : [];
          compiled.else = elseEdge !== undefined ? compileChain(elseEdge.target) : [];
        }
      }
      chain.push(compiled);
      const outgoing = adjacency.outgoing.get(spec.id) ?? [];
      const next = outgoing.find((edge) => edge.sourceHandle === undefined || edge.sourceHandle === "");
      current = spec.kind === "condition" ? undefined : next?.target;
    }
    return chain;
  };

  const definition: Definition = { nodes: compileChain(trigger.id) };
  return { definition, labels };
}

// --- definition -> graph ----------------------------------------------------

const NODE_VERTICAL_GAP = 120;
const BRANCH_X_OFFSET = 300;

interface DecompileState {
  nodes: GraphNodeSpec[];
  edges: GraphEdgeSpec[];
  positions: LayoutMap;
  counters: Record<string, number>;
}

function nextId(state: DecompileState, prefix: string): string {
  const count = (state.counters[prefix] ?? 0) + 1;
  state.counters[prefix] = count;
  return `${prefix}_${count}`;
}

function pushNode(
  state: DecompileState,
  id: string,
  kind: GraphNodeKind,
  config: Record<string, string>,
  position: GraphPosition
): void {
  state.nodes.push({ id, kind, config });
  state.positions[id] = position;
}

function triggerConfig(trigger: Extract<Node, { type: "trigger" }>): Record<string, string> {
  if (trigger.trigger === "schedule" && trigger.spec !== undefined) {
    return {
      every: trigger.spec.every !== undefined ? String(trigger.spec.every) : "",
      cron: trigger.spec.cron ?? "",
    };
  }
  return {};
}

function stepConfig(node: Node): Record<string, string> {
  switch (node.type) {
    case "http.request":
      return {
        method: node.method ?? "GET",
        url: node.url,
        headers: node.headers !== undefined ? JSON.stringify(node.headers, null, 2) : "",
        body: node.body ?? "",
        timeout_ms: node.timeout_ms !== undefined ? String(node.timeout_ms) : "",
      };
    case "transform":
      return { template: node.template };
    case "condition":
      return {
        left: node.left === null ? "" : String(node.left),
        op: node.op,
        right: node.right === null ? "" : String(node.right),
      };
    default:
      return {};
  }
}

/**
 * Decompile a definition into a graph with an automatic layout: the main
 * chain flows top to bottom; condition "then" branches shift right, "else"
 * branches shift left, and nested branches keep offsetting further.
 */
export function definitionToGraph(
  definition: Definition,
  baseId: string
): { nodes: GraphNodeSpec[]; edges: GraphEdgeSpec[]; positions: LayoutMap } {
  const state: DecompileState = {
    nodes: [],
    edges: [],
    positions: {},
    counters: {},
  };

  const walkChain = (nodes: Node[], x: number, startY: number, parentId: string | null, handle: string | null): number => {
    let y = startY;
    let previousId = parentId;
    let previousHandle: string | null = handle;
    for (const node of nodes) {
      let id: string;
      let kind: GraphNodeKind;
      let config: Record<string, string>;
      if (node.type === "trigger") {
        id = node.id !== undefined && NODE_ID_PATTERN.test(node.id) ? node.id : nextId(state, `trigger_${node.trigger}`);
        kind = node.trigger;
        config = triggerConfig(node);
      } else if (node.type === "http.request") {
        id = node.id !== undefined && NODE_ID_PATTERN.test(node.id) ? node.id : nextId(state, "http");
        kind = "http";
        config = stepConfig(node);
      } else if (node.type === "transform") {
        id = node.id !== undefined && NODE_ID_PATTERN.test(node.id) ? node.id : nextId(state, "transform");
        kind = "transform";
        config = stepConfig(node);
      } else {
        id = node.id !== undefined && NODE_ID_PATTERN.test(node.id) ? node.id : nextId(state, "condition");
        kind = "condition";
        config = stepConfig(node);
      }
      pushNode(state, id, kind, config, { x, y });
      if (previousId !== null) {
        state.edges.push({
          source: previousId,
          target: id,
          ...(previousHandle !== null ? { sourceHandle: previousHandle } : {}),
        });
      }
      previousId = id;
      previousHandle = null;
      y += NODE_VERTICAL_GAP;
      if (node.type === "condition") {
        const thenY = walkChain(node.then, x + BRANCH_X_OFFSET, y, id, "then");
        const elseY = walkChain(node.else, x - BRANCH_X_OFFSET, y, id, "else");
        y = Math.max(thenY, elseY);
      }
    }
    return y;
  };

  walkChain(definition.nodes, 0, 0, null, null);
  // Guard against pathological decompile results on huge definitions.
  if (state.nodes.length > 100) {
    throw new ValidationError("definition has more than 100 nodes");
  }
  void baseId;
  return { nodes: state.nodes, edges: state.edges, positions: state.positions };
}

// --- execution-order mapping --------------------------------------------------

/**
 * Node ids in the exact order the engine appends step-log entries: the
 * trigger first, then each step; a condition logs itself, then its taken
 * branch steps. Step log index i maps to result[i] when every node has an id.
 */
export function executionOrderNodeIds(definition: Definition): string[] {
  const ids: string[] = [];
  const walk = (nodes: Node[]): void => {
    for (const node of nodes) {
      if (node.id !== undefined) ids.push(node.id);
      if (node.type === "condition") {
        walk(node.then);
        walk(node.else);
      }
    }
  };
  walk(definition.nodes);
  return ids;
}

/** Safe parse of a stored layout (partial positions are fine). */
export function parseLayout(value: unknown): LayoutMap {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
  const out: LayoutMap = {};
  for (const [id, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!NODE_ID_PATTERN.test(id)) continue;
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) continue;
    const x = (raw as Record<string, unknown>)["x"];
    const y = (raw as Record<string, unknown>)["y"];
    if (typeof x === "number" && Number.isFinite(x) && typeof y === "number" && Number.isFinite(y)) {
      out[id] = { x, y };
    }
  }
  return out;
}
