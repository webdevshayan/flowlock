"use client";

/**
 * Interactive automation builder. Builds {name, definition: {trigger, steps}}
 * and POSTs it to /api/workflows, which normalizes the shape into the
 * canonical nodes array and deploys revision 1. All live validation here
 * mirrors (but never replaces) the server-side validation in
 * src/lib/validate.ts — the server is the source of truth.
 */

import { useMemo, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";

type TriggerKind = "webhook" | "manual" | "schedule";
type StepType = "http.request" | "transform" | "condition";
type Op = "eq" | "neq" | "gt" | "lt" | "contains" | "exists";

const HTTP_METHODS = ["GET", "POST", "PUT", "DELETE"] as const;
const BODYLESS = ["GET", "HEAD", "OPTIONS"] as const;
const OPS: Op[] = ["eq", "neq", "gt", "lt", "contains", "exists"];
const MIN_EVERY = 1;
const MAX_EVERY = 525_600;

interface BuilderStep {
  key: string;
  type: StepType;
  url: string;
  method: string;
  headers: string;
  body: string;
  template: string;
  left: string;
  op: Op;
  right: string;
  thenJson: string;
  elseJson: string;
}

function newStep(type: StepType, key: string): BuilderStep {
  return {
    key,
    type,
    url: "https://",
    method: "GET",
    headers: "",
    body: "",
    template: "",
    left: "",
    op: "eq",
    right: "",
    thenJson: "[]",
    elseJson: "[]",
  };
}

interface TriggerState {
  kind: TriggerKind;
  specMode: "every" | "cron";
  every: string;
  cron: string;
}

// --- client-side validation (mirrors src/lib/validate.ts + cron.ts) ---

function validateEvery(raw: string): string | null {
  if (!/^\d+$/.test(raw.trim())) return "every must be a whole number of minutes";
  const value = Number.parseInt(raw.trim(), 10);
  if (value < MIN_EVERY || value > MAX_EVERY) {
    return `every must be between ${MIN_EVERY} and ${MAX_EVERY} minutes`;
  }
  return null;
}

const CRON_RANGES: Array<[number, number]> = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 7],
];
const CRON_NAMES = ["minute", "hour", "day-of-month", "month", "day-of-week"];

function validateCronTerm(term: string, min: number, max: number): string | null {
  if (term === "") return "empty term";
  let body = term;
  if (term.includes("/")) {
    const [head, stepRaw] = [term.slice(0, term.indexOf("/")), term.slice(term.indexOf("/") + 1)];
    if (!/^\d+$/.test(stepRaw) || Number.parseInt(stepRaw, 10) === 0) {
      return `step "${stepRaw}" must be a positive integer`;
    }
    body = head;
    if (body === "*") return null;
  }
  if (body === "*") return null;
  const match = /^(\d+)(-(\d+))?$/.exec(body);
  if (match === null) return `"${body}" is not a number, a range (a-b), or */step`;
  const lo = Number.parseInt(match[1] as string, 10);
  const hi = match[3] !== undefined ? Number.parseInt(match[3], 10) : lo;
  if (lo < min || hi < min || lo > max || hi > max) {
    return `value ${body} is out of range ${min}-${max}`;
  }
  if (hi < lo) return `range ${lo}-${hi} is reversed`;
  return null;
}

function validateCron(raw: string): string | null {
  const fields = raw.trim().split(/\s+/);
  if (fields.length !== 5) {
    return "cron must have exactly 5 space-separated fields (minute hour day-of-month month day-of-week)";
  }
  for (let i = 0; i < 5; i++) {
    const field = fields[i] ?? "";
    const [min, max] = CRON_RANGES[i] as [number, number];
    for (const term of field.split(",")) {
      const problem = validateCronTerm(term, min, max);
      if (problem !== null) return `${CRON_NAMES[i]} field: ${problem}`;
    }
  }
  return null;
}

function parseHeadersJson(raw: string): { value?: Record<string, string>; error?: string } {
  const trimmed = raw.trim();
  if (trimmed === "") return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed) as unknown;
  } catch {
    return { error: "headers must be valid JSON" };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { error: "headers must be a JSON object" };
  }
  const record = parsed as Record<string, unknown>;
  for (const [key, value] of Object.entries(record)) {
    if (typeof value !== "string") return { error: `header "${key}" must map to a string` };
  }
  return { value: record as Record<string, string> };
}

function parseJsonArray(raw: string, label: string): { value?: unknown[]; error?: string } {
  const trimmed = raw.trim();
  if (trimmed === "") return { value: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed) as unknown;
  } catch {
    return { error: `${label} must be a JSON array` };
  }
  if (!Array.isArray(parsed)) return { error: `${label} must be a JSON array` };
  return { value: parsed };
}

/** Text input to condition operand: numeric-looking strings become numbers. */
function parseOperand(raw: string): string | number | boolean {
  const trimmed = raw.trim();
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) return Number(trimmed);
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  return raw;
}

interface BuildResult {
  value?: Record<string, unknown>;
  error?: string;
}

function buildTriggerState(trigger: TriggerState): BuildResult {
  const node: Record<string, unknown> = { type: "trigger", trigger: trigger.kind };
  if (trigger.kind === "schedule") {
    if (trigger.specMode === "every") {
      const problem = validateEvery(trigger.every);
      if (problem !== null) return { error: problem };
      node["spec"] = { every: Number.parseInt(trigger.every.trim(), 10) };
    } else {
      const problem = validateCron(trigger.cron);
      if (problem !== null) return { error: problem };
      node["spec"] = { cron: trigger.cron.trim() };
    }
  }
  return { value: node };
}

function buildStep(step: BuilderStep): BuildResult {
  if (step.type === "http.request") {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(step.url.trim());
    } catch {
      return { error: "url must be a valid URL" };
    }
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      return { error: "url must use http or https" };
    }
    if (!(HTTP_METHODS as readonly string[]).includes(step.method)) {
      return { error: `method ${step.method} is not supported` };
    }
    const node: Record<string, unknown> = { type: "http.request", url: step.url.trim(), method: step.method };
    const headers = parseHeadersJson(step.headers);
    if (headers.error !== undefined) return { error: headers.error };
    if (headers.value !== undefined) node["headers"] = headers.value;
    if (step.body.trim() !== "") {
      if ((BODYLESS as readonly string[]).includes(step.method)) {
        return { error: `body is not allowed for ${step.method} requests` };
      }
      node["body"] = step.body;
    }
    return { value: node };
  }
  if (step.type === "transform") {
    return { value: { type: "transform", template: step.template } };
  }
  // condition
  if (step.left.trim() === "") return { error: "left operand is required" };
  if (step.op === "exists" && !/^\{\{\s*[A-Za-z0-9_.-]+\s*\}\}$/.test(step.left.trim())) {
    return { error: 'op "exists" requires a {{path}} reference as left operand' };
  }
  const thenBranch = parseJsonArray(step.thenJson, "then");
  if (thenBranch.error !== undefined) return { error: thenBranch.error };
  const elseBranch = parseJsonArray(step.elseJson, "else");
  if (elseBranch.error !== undefined) return { error: elseBranch.error };
  return {
    value: {
      type: "condition",
      left: parseOperand(step.left),
      op: step.op,
      right: parseOperand(step.right),
      then: thenBranch.value ?? [],
      else: elseBranch.value ?? [],
    },
  };
}

function stepTypeLabel(step: BuilderStep): string {
  return step.type;
}

export default function BuilderForm() {
  const router = useRouter();
  const [name, setName] = useState("");
  const [trigger, setTrigger] = useState<TriggerState>({
    kind: "webhook",
    specMode: "every",
    every: "15",
    cron: "*/15 * * * *",
  });
  const [steps, setSteps] = useState<BuilderStep[]>([newStep("transform", "s1")]);
  const [nextKey, setNextKey] = useState(2);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  function updateStep(key: string, patch: Partial<BuilderStep>): void {
    setSteps((current) => current.map((step) => (step.key === key ? { ...step, ...patch } : step)));
  }

  function addStep(type: StepType): void {
    setSteps((current) => [...current, newStep(type, `s${nextKey}`)]);
    setNextKey((value) => value + 1);
  }

  function removeStep(key: string): void {
    setSteps((current) => (current.length === 1 ? current : current.filter((step) => step.key !== key)));
  }

  function moveStep(key: string, delta: -1 | 1): void {
    setSteps((current) => {
      const index = current.findIndex((step) => step.key === key);
      const target = index + delta;
      if (index === -1 || target < 0 || target >= current.length) return current;
      const copy = [...current];
      const [moved] = copy.splice(index, 1);
      copy.splice(target, 0, moved as BuilderStep);
      return copy;
    });
  }

  const triggerError = trigger.kind === "schedule" ? buildTriggerState(trigger).error ?? null : null;

  // Per-step live errors: derived on every render, never stored.
  const stepErrors = useMemo(() => {
    const map = new Map<string, string | null>();
    for (const step of steps) {
      map.set(step.key, buildStep(step).error ?? null);
    }
    return map;
  }, [steps]);

  const preview = useMemo(() => {
    const builtTrigger = buildTriggerState(trigger);
    const builtSteps = steps.map((step) => {
      const built = buildStep(step);
      return built.value ?? { type: step.type, invalid: built.error ?? "invalid step" };
    });
    return JSON.stringify(
      {
        name: name === "" ? "<<workflow name>>" : name,
        definition: {
          trigger: builtTrigger.value ?? { invalid: builtTrigger.error ?? "invalid trigger" },
          steps: builtSteps,
        },
      },
      null,
      2
    );
  }, [name, trigger, steps]);

  async function onSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setError(null);
    const builtTrigger = buildTriggerState(trigger);
    if (builtTrigger.error !== undefined || builtTrigger.value === undefined) {
      setError(`Trigger: ${builtTrigger.error ?? "invalid trigger"}`);
      return;
    }
    const builtSteps: Record<string, unknown>[] = [];
    for (const step of steps) {
      const built = buildStep(step);
      if (built.error !== undefined || built.value === undefined) {
        setError(`Step ${stepTypeLabel(step)}: ${built.error ?? "invalid step"}`);
        return;
      }
      builtSteps.push(built.value);
    }
    setBusy(true);
    try {
      const response = await fetch("/api/workflows", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name,
          definition: { trigger: builtTrigger.value, steps: builtSteps },
        }),
      });
      const payload = (await response.json().catch(() => null)) as {
        workflow?: { id?: string };
        error?: string;
      } | null;
      const workflowId = payload?.workflow?.id;
      if (response.ok && typeof workflowId === "string") {
        router.push(`/workflows/${workflowId}`);
        return;
      }
      setError(payload?.error ?? `request failed (${response.status})`);
    } catch {
      setError("network error — is the server running?");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="builder-grid">
      <form onSubmit={onSubmit} className="form builder-form">
        <label htmlFor="wf-name">Workflow name</label>
        <input
          id="wf-name"
          type="text"
          required
          maxLength={200}
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder="e.g. daily report fetcher"
        />

        <h2>Trigger</h2>
        <label htmlFor="trigger-kind">Type</label>
        <select
          id="trigger-kind"
          value={trigger.kind}
          onChange={(event) => setTrigger({ ...trigger, kind: event.target.value as TriggerKind })}
        >
          <option value="webhook">webhook</option>
          <option value="manual">manual</option>
          <option value="schedule">schedule</option>
        </select>

        {trigger.kind === "schedule" ? (
          <fieldset className="step-card">
            <legend>Schedule spec</legend>
            <div className="radio-row">
              <label>
                <input
                  type="radio"
                  name="spec-mode"
                  checked={trigger.specMode === "every"}
                  onChange={() => setTrigger({ ...trigger, specMode: "every" })}
                />{" "}
                every N minutes
              </label>
              <label>
                <input
                  type="radio"
                  name="spec-mode"
                  checked={trigger.specMode === "cron"}
                  onChange={() => setTrigger({ ...trigger, specMode: "cron" })}
                />{" "}
                cron expression
              </label>
            </div>
            {trigger.specMode === "every" ? (
              <>
                <label htmlFor="every-minutes">Run every N minutes (1-525600)</label>
                <input
                  id="every-minutes"
                  type="number"
                  min={1}
                  max={525600}
                  value={trigger.every}
                  onChange={(event) => setTrigger({ ...trigger, every: event.target.value })}
                />
              </>
            ) : (
              <>
                <label htmlFor="cron-expr">
                  Cron expression, 5 fields, evaluated in UTC (e.g. 30 2 * * *)
                </label>
                <input
                  id="cron-expr"
                  type="text"
                  value={trigger.cron}
                  onChange={(event) => setTrigger({ ...trigger, cron: event.target.value })}
                  placeholder="*/15 * * * *"
                />
              </>
            )}
            {triggerError !== null ? <p className="error-inline">{triggerError}</p> : null}
            <p className="muted">Schedules run when the tick endpoint fires — flowlock listens 24/7.</p>
          </fieldset>
        ) : (
          <p className="muted">
            {trigger.kind === "webhook"
              ? "The workflow runs whenever POST /api/hooks/{id} receives a request."
              : "Runs happen via the Run now button or POST /api/workflows/{id}/runs."}
          </p>
        )}

        <h2>Steps</h2>
        <p className="muted">Executed in order, top to bottom. Use up / down to reorder.</p>
        {steps.map((step, index) => {
          const stepError = stepErrors.get(step.key) ?? null;
          return (
            <fieldset key={step.key} className="step-card">
              <legend>
                Step {index + 1} — {step.type}
              </legend>
              <div className="step-controls">
                <button type="button" className="text-button" onClick={() => moveStep(step.key, -1)} disabled={index === 0}>
                  up
                </button>
                <button
                  type="button"
                  className="text-button"
                  onClick={() => moveStep(step.key, 1)}
                  disabled={index === steps.length - 1}
                >
                  down
                </button>
                <button
                  type="button"
                  className="text-button"
                  onClick={() => removeStep(step.key)}
                  disabled={steps.length === 1}
                >
                  remove
                </button>
              </div>

              <label htmlFor={`type-${step.key}`}>Step type</label>
              <select
                id={`type-${step.key}`}
                value={step.type}
                onChange={(event) => updateStep(step.key, { type: event.target.value as StepType })}
              >
                <option value="http.request">http.request</option>
                <option value="transform">transform</option>
                <option value="condition">condition</option>
              </select>

              {step.type === "http.request" ? (
                <>
                  <label htmlFor={`url-${step.key}`}>URL (http or https)</label>
                  <input
                    id={`url-${step.key}`}
                    type="text"
                    value={step.url}
                    onChange={(event) => updateStep(step.key, { url: event.target.value })}
                  />
                  <label htmlFor={`method-${step.key}`}>Method</label>
                  <select
                    id={`method-${step.key}`}
                    value={step.method}
                    onChange={(event) => updateStep(step.key, { method: event.target.value })}
                  >
                    {HTTP_METHODS.map((method) => (
                      <option key={method} value={method}>
                        {method}
                      </option>
                    ))}
                  </select>
                  <label htmlFor={`headers-${step.key}`}>Headers (optional JSON object)</label>
                  <textarea
                    id={`headers-${step.key}`}
                    rows={3}
                    spellCheck={false}
                    placeholder='{"Accept": "application/json"}'
                    value={step.headers}
                    onChange={(event) => updateStep(step.key, { headers: event.target.value })}
                  />
                  <label htmlFor={`body-${step.key}`}>
                    Body template (optional; not allowed for GET/HEAD/OPTIONS)
                  </label>
                  <textarea
                    id={`body-${step.key}`}
                    rows={3}
                    spellCheck={false}
                    placeholder={"payload for {{input.x}}"}
                    value={step.body}
                    onChange={(event) => updateStep(step.key, { body: event.target.value })}
                  />
                </>
              ) : null}

              {step.type === "transform" ? (
                <>
                  <label htmlFor={`template-${step.key}`}>
                    {"Template ({{input.*}} / {{outputs.N.*}} / {{last}})"}
                  </label>
                  <textarea
                    id={`template-${step.key}`}
                    rows={3}
                    spellCheck={false}
                    placeholder="hello {{input.name}}"
                    value={step.template}
                    onChange={(event) => updateStep(step.key, { template: event.target.value })}
                  />
                </>
              ) : null}

              {step.type === "condition" ? (
                <>
                  <div className="condition-grid">
                    <div>
                      <label htmlFor={`left-${step.key}`}>Left (value or {"{{path}}"})</label>
                      <input
                        id={`left-${step.key}`}
                        type="text"
                        value={step.left}
                        onChange={(event) => updateStep(step.key, { left: event.target.value })}
                      />
                    </div>
                    <div>
                      <label htmlFor={`op-${step.key}`}>Operator</label>
                      <select
                        id={`op-${step.key}`}
                        value={step.op}
                        onChange={(event) => updateStep(step.key, { op: event.target.value as Op })}
                      >
                        {OPS.map((op) => (
                          <option key={op} value={op}>
                            {op}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label htmlFor={`right-${step.key}`}>Right (value or {"{{path}}"})</label>
                      <input
                        id={`right-${step.key}`}
                        type="text"
                        value={step.right}
                        onChange={(event) => updateStep(step.key, { right: event.target.value })}
                      />
                    </div>
                  </div>
                  <label htmlFor={`then-${step.key}`}>then — advanced — JSON array of steps</label>
                  <textarea
                    id={`then-${step.key}`}
                    rows={3}
                    spellCheck={false}
                    value={step.thenJson}
                    onChange={(event) => updateStep(step.key, { thenJson: event.target.value })}
                  />
                  <label htmlFor={`else-${step.key}`}>else — advanced — JSON array of steps</label>
                  <textarea
                    id={`else-${step.key}`}
                    rows={3}
                    spellCheck={false}
                    value={step.elseJson}
                    onChange={(event) => updateStep(step.key, { elseJson: event.target.value })}
                  />
                </>
              ) : null}

              {stepError !== null ? <p className="error-inline">{stepError}</p> : null}
            </fieldset>
          );
        })}

        <div className="add-step-row">
          <span className="muted">Add:</span>
          <button type="button" className="text-button" onClick={() => addStep("http.request")}>
            http.request
          </button>
          <button type="button" className="text-button" onClick={() => addStep("transform")}>
            transform
          </button>
          <button type="button" className="text-button" onClick={() => addStep("condition")}>
            condition
          </button>
        </div>

        {error !== null ? (
          <p className="error-inline" role="alert">
            {error}
          </p>
        ) : null}
        <button type="submit" disabled={busy}>
          {busy ? "Creating…" : "Create workflow"}
        </button>
      </form>

      <div className="builder-preview">
        <h2>Preview</h2>
        <p className="muted">
          The request body this form will send: <code>&#123;name, definition: &#123;trigger, steps&#125;&#125;</code>.
        </p>
        <pre>{preview}</pre>
      </div>
    </div>
  );
}
