/**
 * Shared metadata for the visual editor's draggable node kinds: palette
 * grouping, drawer fields, defaults and one-line summaries. Pure module,
 * imported by both the canvas node component and the config drawer.
 */

import type { GraphNodeKind } from "@/lib/graph";

export type FieldUiType = "text" | "textarea" | "number" | "select";

export interface FieldDef {
  key: string;
  label: string;
  type: FieldUiType;
  options?: readonly string[];
  placeholder?: string;
  help?: string;
  mono?: boolean;
}

export type NodeGroup = "trigger" | "action" | "logic";

export interface KindMeta {
  kind: GraphNodeKind;
  label: string;
  group: NodeGroup;
  summary: string;
  /** Palette + card accent color. */
  accent: string;
  fields: readonly FieldDef[];
  defaults: Record<string, string>;
  summaryOf: (config: Record<string, string>) => string;
}

export const NODE_CATALOG: readonly KindMeta[] = [
  {
    kind: "webhook",
    label: "Webhook",
    group: "trigger",
    summary: "Runs when an HTTP request hits the workflow's endpoint, 24/7.",
    accent: "#d97706",
    fields: [],
    defaults: {},
    summaryOf: () => "listens for HTTP requests",
  },
  {
    kind: "manual",
    label: "Manual",
    group: "trigger",
    summary: "Runs on demand from the workflow page, API or the editor.",
    accent: "#d97706",
    fields: [],
    defaults: {},
    summaryOf: () => "run by hand",
  },
  {
    kind: "schedule",
    label: "Schedule",
    group: "trigger",
    summary: "Fires on an interval or cron expression (UTC) — the tick endpoint drives it.",
    accent: "#d97706",
    fields: [
      {
        key: "every",
        label: "Every (minutes)",
        type: "number",
        placeholder: "15",
        help: "Fixed interval, 1 to 525600 minutes. Set exactly one of interval or cron.",
      },
      {
        key: "cron",
        label: "Cron expression (UTC)",
        type: "text",
        placeholder: "*/15 * * * *",
        mono: true,
        help: "5-field minute-granularity cron. Set exactly one of interval or cron.",
      },
    ],
    defaults: { every: "15" },
    summaryOf: (config) => {
      if ((config["every"] ?? "").trim() !== "") return `every ${config["every"]} min`;
      if ((config["cron"] ?? "").trim() !== "") return `cron ${config["cron"]}`;
      return "not configured";
    },
  },
  {
    kind: "http",
    label: "HTTP request",
    group: "action",
    summary: "Calls any URL with a method, headers and body. Output: status, body, body_json.",
    accent: "#2563eb",
    fields: [
      {
        key: "method",
        label: "Method",
        type: "select",
        options: ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"],
      },
      {
        key: "url",
        label: "URL",
        type: "text",
        placeholder: "https://api.example.com/v1/thing",
        mono: true,
        help: "http/https only. Private-network requests are blocked at run time.",
      },
      {
        key: "headers",
        label: "Headers (JSON)",
        type: "textarea",
        placeholder: '{"content-type": "application/json"}',
        mono: true,
        help: 'Optional JSON object, e.g. {"content-type": "application/json"}.',
      },
      {
        key: "body",
        label: "Body",
        type: "textarea",
        placeholder: '{"event": "{{input.event}}"}',
        mono: true,
        help: "Not allowed for GET/HEAD/OPTIONS. Templates like {{input.x}} are substituted.",
      },
      {
        key: "timeout_ms",
        label: "Timeout (ms)",
        type: "number",
        placeholder: "10000",
        help: "1 to 60000. Defaults to the platform step timeout.",
      },
    ],
    defaults: { method: "GET" },
    summaryOf: (config) => {
      const method = (config["method"] ?? "GET").toUpperCase();
      const url = (config["url"] ?? "").trim();
      return url === "" ? `${method} — set a URL` : `${method} ${url}`;
    },
  },
  {
    kind: "transform",
    label: "Transform",
    group: "action",
    summary: "Builds a text output from templates like {{input.x}} or {{outputs.http_1.body_json.x}}.",
    accent: "#0d9488",
    fields: [
      {
        key: "template",
        label: "Template",
        type: "textarea",
        placeholder: "deployed {{input.repo}} at {{outputs.http_1.body_json.url}}",
        mono: true,
        help: "Missing {{references}} fail the run on purpose — the audit shows exactly what was unresolved.",
      },
    ],
    defaults: {},
    summaryOf: (config) => {
      const template = (config["template"] ?? "").trim();
      return template === "" ? "empty template" : template.length > 60 ? `${template.slice(0, 57)}...` : template;
    },
  },
  {
    kind: "condition",
    label: "Condition (if / else)",
    group: "logic",
    summary: "Branches the flow: only the matching then/else branch runs.",
    accent: "#7c3aed",
    fields: [
      {
        key: "left",
        label: "Left value",
        type: "text",
        placeholder: "{{input.status}}",
        mono: true,
        help: 'A "{{path}}" reference or a literal. "42"/"true" become numbers/booleans.',
      },
      {
        key: "op",
        label: "Operator",
        type: "select",
        options: ["eq", "neq", "gt", "lt", "contains", "exists"],
      },
      {
        key: "right",
        label: "Right value",
        type: "text",
        placeholder: "ok",
        mono: true,
        help: 'Not needed for "exists".',
      },
    ],
    defaults: { op: "eq" },
    summaryOf: (config) => {
      const left = (config["left"] ?? "?").trim() || "?";
      const op = config["op"] ?? "eq";
      const right = op === "exists" ? "" : ` ${(config["right"] ?? "?").trim() || "?"}`;
      return `${left} ${op}${right}`;
    },
  },
] as const;

const CATALOG_BY_KIND = new Map(NODE_CATALOG.map((meta) => [meta.kind, meta]));

export function kindMeta(kind: GraphNodeKind): KindMeta {
  const meta = CATALOG_BY_KIND.get(kind);
  if (meta === undefined) throw new Error(`unknown node kind: ${kind}`);
  return meta;
}

export const GROUP_ORDER: readonly NodeGroup[] = ["trigger", "action", "logic"] as const;

export const GROUP_LABELS: Record<NodeGroup, string> = {
  trigger: "Triggers",
  action: "Actions",
  logic: "Logic",
};

/** Stable id prefixes; ids double as output aliases ({{outputs.http_1.*}}). */
export const KIND_ID_PREFIX: Record<GraphNodeKind, string> = {
  webhook: "webhook",
  manual: "manual",
  schedule: "schedule",
  http: "http",
  transform: "transform",
  condition: "condition",
};
