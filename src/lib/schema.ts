/**
 * Workflow definition schema. A definition is a JSON document deployed as an
 * immutable revision; these types are the validated shape the engine executes.
 */

export type TriggerKind = "webhook" | "manual" | "schedule";
export type ConditionOp = "eq" | "neq" | "gt" | "lt" | "contains" | "exists";

/**
 * Schedule trigger spec. Exactly one of `every` (fixed interval, minutes) or
 * `cron` (5-field minute-granularity cron, evaluated in UTC) must be present.
 */
export interface ScheduleSpec {
  every?: number;
  cron?: string;
}

/**
 * A condition operand is either a literal JSON value or a context reference
 * of the form "{{dot.path}}" (same syntax as transform templates).
 */
export type Operand = string | number | boolean | null;

export interface TriggerNode {
  type: "trigger";
  trigger: TriggerKind;
  /** Only valid when trigger === "schedule"; strictly validated. */
  spec?: ScheduleSpec;
  id?: string;
}

export interface HttpRequestNode {
  type: "http.request";
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeout_ms?: number;
  id?: string;
}

export interface TransformNode {
  type: "transform";
  template: string;
  id?: string;
}

export interface ConditionNode {
  type: "condition";
  left: Operand;
  op: ConditionOp;
  right: Operand;
  then: Node[];
  else: Node[];
  id?: string;
}

export type Node = TriggerNode | HttpRequestNode | TransformNode | ConditionNode;

export interface Definition {
  nodes: Node[];
}

export type StepType = Node["type"];

/** Per-step audit log entry persisted with every run. */
export interface StepLogEntry {
  index: number;
  type: StepType;
  ok: boolean;
  ms: number;
  /** JSON-stringified step output, truncated to ~500 chars. */
  output_preview: string;
  error?: string;
}

export type RunStatus = "queued" | "running" | "success" | "failed";

/** Pattern for {{dot.path}} references in templates and condition operands. */
export const REF_PATTERN = /^\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}$/;

/** Global variant of REF_PATTERN used for template substitution. */
export const GLOBAL_REF_PATTERN = /\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g;

export const CONDITION_OPS: readonly ConditionOp[] = [
  "eq",
  "neq",
  "gt",
  "lt",
  "contains",
  "exists",
] as const;

export const HTTP_METHODS: readonly string[] = [
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS",
] as const;

/** Methods that must not carry a request body. */
export const BODYLESS_METHODS: readonly string[] = ["GET", "HEAD", "OPTIONS"] as const;

/** Node ids are optional, short, URL/JSON-safe labels used as output aliases. */
export const NODE_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

// Size caps (guards against oversized definitions, inputs and payloads).
export const MAX_DEFINITION_CHARS = 100_000;
export const MAX_NODES = 100;
export const MAX_CONDITION_DEPTH = 32;
export const MAX_INPUT_CHARS = 100_000;
export const MAX_BODY_CHARS = 200_000;
export const MAX_HTTP_BODY_CHARS = 100_000;
export const MAX_HEADER_VALUE_CHARS = 4_096;
export const MAX_HEADERS = 50;
export const MAX_TIMEOUT_MS = 60_000;
/** ~1MB response cap for http.request steps. */
export const MAX_RESPONSE_BYTES = 1_048_576;
/** Step log output previews are truncated to ~500 chars. */
export const OUTPUT_PREVIEW_CHARS = 500;

// Schedule trigger bounds.
/** Shortest schedule interval: 1 minute. */
export const MIN_EVERY_MINUTES = 1;
/** Longest schedule interval: one year, in minutes. */
export const MAX_EVERY_MINUTES = 525_600;
