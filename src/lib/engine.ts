/**
 * flowlock execution engine. Pure: takes a validated Definition plus an input
 * value, returns a run result with a per-step audit log. No store access and
 * no environment reads — guards come in via EngineOptions.
 */

import {
  GLOBAL_REF_PATTERN,
  BODYLESS_METHODS,
  MAX_RESPONSE_BYTES,
  OUTPUT_PREVIEW_CHARS,
  REF_PATTERN,
  type ConditionNode,
  type Definition,
  type HttpRequestNode,
  type Node,
  type Operand,
  type StepLogEntry,
} from "./schema";
import {
  MaxStepsError,
  ResponseTooLargeError,
  StepTimeoutError,
  UnresolvedReferenceError,
} from "./errors";
import { assertPublicUrl, type DnsResolver } from "./ssrf";
import { safeStringify } from "./stringify";

export interface EngineOptions {
  /** Maximum number of executed nodes (default 20). */
  maxSteps?: number;
  /** Per-step timeout in ms (default 10000). */
  stepTimeoutMs?: number;
  /** Injectable fetch for tests / alternate runtimes. */
  fetchImpl?: typeof fetch;
  /** Injectable DNS resolver for the SSRF guard. */
  resolveDns?: DnsResolver;
  /** Injectable clock (ms) for tests. */
  now?: () => number;
}

export interface EngineResult {
  status: "success" | "failed";
  steps: StepLogEntry[];
  /** Output of the last executed step (in-memory only; runs persist the log). */
  output: unknown;
  error: string | null;
}

interface ExecutionContext {
  input: unknown;
  /** Step outputs keyed by node index ("0", "1", ...) and by node id when set. */
  outputs: Record<string, unknown>;
  /** Output of the previously executed step. */
  last: unknown;
}

class EngineAbort extends Error {
  override name = "EngineAbort";
  constructor(message: string) {
    super(message);
  }
}

export interface LookupResult {
  found: boolean;
  value: unknown;
}

/**
 * Resolve a dot-separated path against a context object.
 * A path is "found" only when every segment exists and the final value is
 * not undefined — a present-but-undefined value is reported as NOT found
 * (JSON contexts can never contain undefined; the contract stays strict).
 * `null` is a real value and IS found.
 */
export function lookupPath(root: unknown, path: string): LookupResult {
  if (path === "") return { found: false, value: undefined };
  const segments = path.split(".");
  let current: unknown = root;
  for (const segment of segments) {
    if (current === null || typeof current !== "object") {
      return { found: false, value: undefined };
    }
    const container = current as Record<string, unknown>;
    if (!(segment in container)) {
      return { found: false, value: undefined };
    }
    current = container[segment];
    if (current === undefined) {
      // Regression guard: a found path must never report found=true for an
      // undefined value.
      return { found: false, value: undefined };
    }
  }
  return { found: true, value: current };
}

function isReference(value: string): boolean {
  return REF_PATTERN.test(value);
}

function referencePath(value: string): string {
  const match = REF_PATTERN.exec(value);
  return match !== null && match[1] !== undefined ? match[1] : "";
}

function formatValue(value: unknown): string {
  if (value === null) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return safeStringify(value);
}

/** JSON-stringified step output, truncated to ~500 chars. */
export function outputPreview(value: unknown): string {
  const raw = safeStringify(value);
  if (raw.length <= OUTPUT_PREVIEW_CHARS) return raw;
  return raw.slice(0, OUTPUT_PREVIEW_CHARS - 3) + "...";
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a === "object" && typeof b === "object" && a !== null && b !== null) {
    return safeStringify(a) === safeStringify(b);
  }
  return false;
}

/** Substitute every {{dot.path}} in a template from the execution context. */
export function resolveTemplate(template: string, context: ExecutionContext): string {
  return template.replace(GLOBAL_REF_PATTERN, (_match, rawPath: string) => {
    const { found, value } = lookupPath(context, rawPath);
    if (!found) {
      throw new UnresolvedReferenceError(`{{${rawPath}}}`);
    }
    return formatValue(value);
  });
}

function resolveOperand(operand: Operand, context: ExecutionContext): unknown {
  if (typeof operand !== "string" || !isReference(operand)) return operand;
  const { found, value } = lookupPath(context, referencePath(operand));
  if (!found) {
    throw new UnresolvedReferenceError(operand);
  }
  return value;
}

function typeName(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function evaluateCondition(
  node: ConditionNode,
  context: ExecutionContext
): { branch: "then" | "else"; result: boolean } {
  switch (node.op) {
    case "exists": {
      // exists never fails on a missing path — that is its whole purpose.
      if (typeof node.left !== "string" || !isReference(node.left)) {
        throw new Error(`condition op "exists" requires a {{path}} reference as left operand`);
      }
      const { found } = lookupPath(context, referencePath(node.left));
      return { branch: found ? "then" : "else", result: found };
    }
    case "eq": {
      const result = deepEqual(
        resolveOperand(node.left, context),
        resolveOperand(node.right, context)
      );
      return { branch: result ? "then" : "else", result };
    }
    case "neq": {
      const result = !deepEqual(
        resolveOperand(node.left, context),
        resolveOperand(node.right, context)
      );
      return { branch: result ? "then" : "else", result };
    }
    case "gt":
    case "lt": {
      const left = resolveOperand(node.left, context);
      const right = resolveOperand(node.right, context);
      if (typeof left === "number" && typeof right === "number") {
        const result = node.op === "gt" ? left > right : left < right;
        return { branch: result ? "then" : "else", result };
      }
      if (typeof left === "string" && typeof right === "string") {
        const result = node.op === "gt" ? left > right : left < right;
        return { branch: result ? "then" : "else", result };
      }
      throw new Error(
        `condition op "${node.op}" requires two numbers or two strings, got ${typeName(left)} and ${typeName(right)}`
      );
    }
    case "contains": {
      const left = resolveOperand(node.left, context);
      const right = resolveOperand(node.right, context);
      if (typeof left === "string") {
        const result = left.includes(formatValue(right));
        return { branch: result ? "then" : "else", result };
      }
      if (Array.isArray(left)) {
        const result = left.some((item) => deepEqual(item, right));
        return { branch: result ? "then" : "else", result };
      }
      throw new Error(
        `condition op "contains" requires a string or array on the left, got ${typeName(left)}`
      );
    }
  }
}

/** Node ids act as aliases for the step output in {{outputs.*}} lookups. */
function outputKeys(node: Node, index: number): string[] {
  return node.id !== undefined ? [node.id, String(index)] : [String(index)];
}

async function defaultResolveDns(hostname: string): Promise<string[]> {
  const dns = await import("node:dns");
  const records = await dns.promises.lookup(hostname, { all: true, verbatim: true });
  return records.map((record) => record.address);
}

async function executeHttpRequest(
  node: HttpRequestNode,
  signal: AbortSignal,
  options: EngineOptions
): Promise<unknown> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const resolveDns: DnsResolver = options.resolveDns ?? defaultResolveDns;
  const method = node.method ?? "GET";
  const allowsBody = !BODYLESS_METHODS.includes(method);

  // SSRF guard runs inside the step timeout — DNS cannot hang past it.
  await assertPublicUrl(node.url, resolveDns);

  const response = await fetchImpl(node.url, {
    method,
    headers: node.headers,
    body: allowsBody ? node.body : undefined,
    signal,
    // Redirects are rejected: they could bounce past the SSRF check.
    redirect: "error",
  });

  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    headers[key] = value;
  });

  const contentLengthHeader = response.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const declared = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
      throw new ResponseTooLargeError(MAX_RESPONSE_BYTES);
    }
  }

  const body = await readBodyWithCap(response, MAX_RESPONSE_BYTES, signal);

  const output: {
    status: number;
    ok: boolean;
    headers: Record<string, string>;
    body: string;
    body_json?: unknown;
  } = {
    status: response.status,
    // Non-2xx responses do not fail the step; branch on status via condition.
    ok: response.status >= 200 && response.status < 400,
    headers,
    body,
  };
  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("json") && body !== "") {
    try {
      output.body_json = JSON.parse(body) as unknown;
    } catch {
      // Keep the raw body only; the run log preview will show it.
    }
  }
  return output;
}

async function readBodyWithCap(
  response: Response,
  capBytes: number,
  signal: AbortSignal
): Promise<string> {
  if (response.body === null) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  const chunks: string[] = [];
  try {
    for (;;) {
      if (signal.aborted) {
        throw new DOMException("The operation was aborted.", "AbortError");
      }
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > capBytes) {
        throw new ResponseTooLargeError(capBytes);
      }
      chunks.push(decoder.decode(value, { stream: true }));
    }
    chunks.push(decoder.decode());
  } finally {
    try {
      await reader.cancel();
    } catch {
      // Reader may already be closed by the abort.
    }
  }
  return chunks.join("");
}

function runWithTimeout<T>(
  stepType: string,
  timeoutMs: number,
  work: (signal: AbortSignal) => Promise<T>
): Promise<T> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  return (async () => {
    try {
      return await work(controller.signal);
    } catch (err) {
      if (timedOut) throw new StepTimeoutError(stepType, timeoutMs);
      throw err;
    } finally {
      clearTimeout(timer);
    }
  })();
}

/**
 * Execute a definition against an input. Never throws for node failures —
 * failures are recorded in the step log and reported via `status: "failed"`.
 * The step log is appended strictly in execution order: a condition logs its
 * own entry first, then its branch steps continue the same index sequence.
 */
export async function runDefinition(
  definition: Definition,
  input: unknown,
  options: EngineOptions = {}
): Promise<EngineResult> {
  const maxSteps = options.maxSteps ?? 20;
  const stepTimeoutMs = options.stepTimeoutMs ?? 10_000;
  const now = options.now ?? (() => Date.now());

  const steps: StepLogEntry[] = [];
  const outputs: Record<string, unknown> = {};
  let last: unknown = undefined;
  let finalOutput: unknown = undefined;
  let executed = 0;

  const context = (): ExecutionContext => ({ input, outputs, last });

  function recordOk(node: Node, index: number, ms: number, output: unknown): void {
    const entry: StepLogEntry = {
      index,
      type: node.type,
      ok: true,
      ms,
      output_preview: outputPreview(output),
    };
    steps.push(entry);
  }

  function recordFailure(node: Node, ms: number, message: string): void {
    const entry: StepLogEntry = {
      index: steps.length,
      type: node.type,
      ok: false,
      ms,
      output_preview: "",
      error: message,
    };
    steps.push(entry);
  }

  async function runNodes(nodes: Node[]): Promise<void> {
    for (const node of nodes) {
      if (executed >= maxSteps) {
        throw new MaxStepsError(maxSteps);
      }
      executed += 1;
      const started = now();

      if (node.type === "condition") {
        let evaluation: { branch: "then" | "else"; result: boolean };
        try {
          evaluation = evaluateCondition(node, context());
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          recordFailure(node, Math.max(0, now() - started), message);
          throw new EngineAbort(message);
        }
        // The condition's own log entry comes first, then its branch steps.
        const conditionIndex = steps.length;
        recordOk(node, conditionIndex, Math.max(0, now() - started), {
          branch: evaluation.branch,
          result: evaluation.result,
        });
        const branch = evaluation.branch === "then" ? node.then : node.else;
        await runNodes(branch);
        // Branch steps already updated `last`/`finalOutput`; the condition
        // must not overwrite the run output with its own marker.
        const conditionOutput = last === undefined ? null : last;
        for (const key of outputKeys(node, conditionIndex)) {
          outputs[key] = conditionOutput;
        }
        continue;
      }

      let output: unknown;
      try {
        if (node.type === "trigger") {
          // The trigger injects the run input into the context.
          output = input;
        } else if (node.type === "transform") {
          output = resolveTemplate(node.template, context());
        } else {
          const httpRequest = node as HttpRequestNode;
          const effectiveTimeout = Math.min(
            httpRequest.timeout_ms ?? stepTimeoutMs,
            stepTimeoutMs
          );
          output = await runWithTimeout(
            "http.request",
            effectiveTimeout,
            (signal) => executeHttpRequest(httpRequest, signal, options)
          );
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        recordFailure(node, Math.max(0, now() - started), message);
        throw new EngineAbort(message);
      }

      const index = steps.length;
      for (const key of outputKeys(node, index)) {
        outputs[key] = output;
      }
      last = output;
      finalOutput = output;
      recordOk(node, index, Math.max(0, now() - started), output);
    }
  }

  try {
    await runNodes(definition.nodes);
  } catch (err) {
    if (err instanceof EngineAbort) {
      return { status: "failed", steps, output: finalOutput, error: err.message };
    }
    const message = err instanceof Error ? err.message : String(err);
    return { status: "failed", steps, output: finalOutput, error: message };
  }

  return { status: "success", steps, output: finalOutput, error: null };
}
