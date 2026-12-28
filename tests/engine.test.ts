import { describe, expect, it } from "vitest";
import {
  lookupPath,
  outputPreview,
  resolveTemplate,
  runDefinition,
  type EngineOptions,
} from "@/lib/engine";
import type { Definition, Node } from "@/lib/schema";
import { StepTimeoutError } from "@/lib/errors";

function def(nodes: Node[]): Definition {
  return { nodes };
}

const OPTS: EngineOptions = { maxSteps: 20, stepTimeoutMs: 10_000, now: (() => { let t = 0; return () => (t += 5); })() };

describe("lookupPath", () => {
  it("resolves nested paths", () => {
    expect(lookupPath({ a: { b: { c: 7 } } }, "a.b.c")).toEqual({ found: true, value: 7 });
  });

  it("resolves array indices", () => {
    const root = { list: ["x", { deep: true }] };
    expect(lookupPath(root, "list.0")).toEqual({ found: true, value: "x" });
    expect(lookupPath(root, "list.1.deep")).toEqual({ found: true, value: true });
  });

  it("reports null as found (null is a value)", () => {
    expect(lookupPath({ a: null }, "a")).toEqual({ found: true, value: null });
  });

  it("reports missing paths as not found", () => {
    expect(lookupPath({}, "nope")).toEqual({ found: false, value: undefined });
    expect(lookupPath({ a: {} }, "a.b")).toEqual({ found: false, value: undefined });
    expect(lookupPath(null, "a")).toEqual({ found: false, value: undefined });
    expect(lookupPath({ a: 1 }, "")).toEqual({ found: false, value: undefined });
  });

  it("never reports found for an undefined value (regression)", () => {
    // The known past bug: lookupPath returned found=true for present-but-undefined.
    expect(lookupPath({ a: undefined }, "a")).toEqual({ found: false, value: undefined });
    expect(lookupPath({ a: { b: undefined } }, "a.b")).toEqual({ found: false, value: undefined });
    expect(lookupPath({ a: { b: undefined } }, "a.b.c")).toEqual({ found: false, value: undefined });
  });
});

describe("transform / resolveTemplate", () => {
  const context = {
    input: { name: "world", count: 2, flag: true, nothing: null, nested: { x: { y: [10, 20] } } },
    outputs: {
      "0": { status: 200, body_json: { value: "hi" } },
      "1": "plain string",
    },
    last: "plain string",
  };

  it("substitutes string, number and boolean values", () => {
    expect(resolveTemplate("hello {{input.name}}!", context)).toBe("hello world!");
    expect(resolveTemplate("n={{input.count}}", context)).toBe("n=2");
    expect(resolveTemplate("f={{input.flag}}", context)).toBe("f=true");
  });

  it("substitutes null as empty string and objects as JSON", () => {
    expect(resolveTemplate("[{{input.nothing}}]", context)).toBe("[]");
    expect(resolveTemplate("{{outputs.0.body_json}}", context)).toBe('{"value":"hi"}');
  });

  it("supports outputs, aliases and last", () => {
    expect(resolveTemplate("{{outputs.0.status}}", context)).toBe("200");
    expect(resolveTemplate("{{last}}", context)).toBe("plain string");
    expect(resolveTemplate("{{outputs.1}}", context)).toBe("plain string");
  });

  it("resolves nested array paths", () => {
    expect(resolveTemplate("{{input.nested.x.y.1}}", context)).toBe("20");
  });

  it("leaves text without references untouched", () => {
    expect(resolveTemplate("no refs here", context)).toBe("no refs here");
  });

  it("throws UnresolvedReferenceError for missing paths", () => {
    expect(() => resolveTemplate("{{input.missing}}", context)).toThrowError(/unresolved reference: \{\{input\.missing\}\}/);
  });
});

describe("runDefinition: trigger + transform", () => {
  it("logs the trigger step first and produces the transform output", async () => {
    const result = await runDefinition(
      def([
        { type: "trigger", trigger: "manual" },
        { type: "transform", template: "hello {{input.name}}" },
      ]),
      { name: "shayan" },
      OPTS
    );
    expect(result.status).toBe("success");
    expect(result.error).toBeNull();
    expect(result.steps).toHaveLength(2);
    expect(result.steps[0]?.type).toBe("trigger");
    expect(result.steps[0]?.ok).toBe(true);
    expect(result.steps[0]?.index).toBe(0);
    expect(result.steps[0]?.output_preview).toContain("shayan");
    expect(result.steps[1]?.index).toBe(1);
    expect(result.output).toBe("hello shayan");
  });

  it("references prior outputs by index and node id", async () => {
    const result = await runDefinition(
      def([
        { type: "trigger", trigger: "manual" },
        { type: "transform", template: "{{input.a}}-one", id: "first" },
        { type: "transform", template: "{{outputs.1}}/{{outputs.first}}/{{last}}" },
      ]),
      { a: "A" },
      OPTS
    );
    expect(result.status).toBe("success");
    expect(result.output).toBe("A-one/A-one/A-one");
  });
});

describe("runDefinition: condition ops", () => {
  const trigger: Node = { type: "trigger", trigger: "manual" };

  const cases: Array<{
    name: string;
    left: unknown;
    op: string;
    right: unknown;
    input: unknown;
    expectedBranch: "then" | "else";
  }> = [
    { name: "eq numbers", left: "{{input.n}}", op: "eq", right: 3, input: { n: 3 }, expectedBranch: "then" },
    { name: "eq strict type", left: "{{input.n}}", op: "eq", right: "3", input: { n: 3 }, expectedBranch: "else" },
    { name: "eq object deep", left: "{{input.o}}", op: "eq", right: { a: 1, b: [2] }, input: { o: { a: 1, b: [2] } }, expectedBranch: "then" },
    { name: "neq", left: "{{input.n}}", op: "neq", right: 4, input: { n: 3 }, expectedBranch: "then" },
    { name: "gt numbers", left: "{{input.n}}", op: "gt", right: 2, input: { n: 3 }, expectedBranch: "then" },
    { name: "gt boundary", left: "{{input.n}}", op: "gt", right: 3, input: { n: 3 }, expectedBranch: "else" },
    { name: "lt strings", left: "{{input.s}}", op: "lt", right: "b", input: { s: "a" }, expectedBranch: "then" },
    { name: "contains substring", left: "{{input.s}}", op: "contains", right: "ell", input: { s: "hello" }, expectedBranch: "then" },
    { name: "contains array member", left: "{{input.list}}", op: "contains", right: { id: 2 }, input: { list: [{ id: 1 }, { id: 2 }] }, expectedBranch: "then" },
    { name: "contains not found", left: "{{input.s}}", op: "contains", right: "zz", input: { s: "hello" }, expectedBranch: "else" },
  ];

  for (const tc of cases) {
    it(`op ${tc.name} takes the ${tc.expectedBranch} branch`, async () => {
      const result = await runDefinition(
        def([
          trigger,
          {
            type: "condition",
            left: tc.left as string,
            op: tc.op as never,
            right: tc.right as never,
            then: [{ type: "transform", template: "then-branch" }],
            else: [{ type: "transform", template: "else-branch" }],
          },
        ]),
        tc.input,
        OPTS
      );
      expect(result.status).toBe("success");
      expect(result.output).toBe(`${tc.expectedBranch}-branch`);
    });
  }

  it("op exists is true for present values including null", async () => {
    const result = await runDefinition(
      def([
        trigger,
        {
          type: "condition",
          left: "{{input.maybe}}",
          op: "exists",
          right: null,
          then: [{ type: "transform", template: "yes" }],
          else: [{ type: "transform", template: "no" }],
        },
      ]),
      { maybe: null },
      OPTS
    );
    expect(result.status).toBe("success");
    expect(result.output).toBe("yes");
  });

  it("op exists is false for missing paths without failing the run", async () => {
    const result = await runDefinition(
      def([
        trigger,
        {
          type: "condition",
          left: "{{input.absent}}",
          op: "exists",
          right: null,
          then: [{ type: "transform", template: "yes" }],
          else: [{ type: "transform", template: "no" }],
        },
      ]),
      {},
      OPTS
    );
    expect(result.status).toBe("success");
    expect(result.output).toBe("no");
    expect(result.error).toBeNull();
  });

  it("unresolved reference in eq fails the run", async () => {
    const result = await runDefinition(
      def([
        trigger,
        {
          type: "condition",
          left: "{{input.absent}}",
          op: "eq",
          right: 1,
          then: [],
          else: [],
        },
      ]),
      {},
      OPTS
    );
    expect(result.status).toBe("failed");
    expect(result.error).toMatch(/unresolved reference/);
    const conditionStep = result.steps[1];
    expect(conditionStep?.ok).toBe(false);
  });

  it("gt with mixed types fails the step", async () => {
    const result = await runDefinition(
      def([
        trigger,
        {
          type: "condition",
          left: "{{input.s}}",
          op: "gt",
          right: 5,
          then: [],
          else: [],
        },
      ]),
      { s: "text" },
      OPTS
    );
    expect(result.status).toBe("failed");
    expect(result.error).toMatch(/requires two numbers or two strings/);
  });
});

describe("runDefinition: condition branches", () => {
  const trigger: Node = { type: "trigger", trigger: "manual" };

  it("executes only the matching branch, keeps the log ordered, keeps the branch output", async () => {
    const result = await runDefinition(
      def([
        trigger,
        {
          type: "condition",
          left: "{{input.n}}",
          op: "gt",
          right: 10,
          then: [
            { type: "transform", template: "big-{{input.n}}", id: "big" },
            { type: "transform", template: "{{outputs.big}}-again" },
          ],
          else: [{ type: "transform", template: "small" }],
        },
        { type: "transform", template: "after:{{last}}" },
      ]),
      { n: 42 },
      OPTS
    );
    expect(result.status).toBe("success");
    // Log order: trigger, condition, then-branch steps, post-condition step.
    expect(result.steps.map((s) => s.type)).toEqual(["trigger", "condition", "transform", "transform", "transform"]);
    expect(result.steps.map((s) => s.index)).toEqual([0, 1, 2, 3, 4]);
    expect(result.steps[1]?.output_preview).toContain('"branch":"then"');
    // Branch output must survive: condition must not overwrite the run output.
    expect(result.output).toBe("after:big-42-again");
    // The skipped else branch must not appear in the log.
    expect(result.steps.filter((s) => s.output_preview === '"small"')).toHaveLength(0);
  });

  it("takes the else branch and logs it", async () => {
    const result = await runDefinition(
      def([
        trigger,
        {
          type: "condition",
          left: "{{input.n}}",
          op: "gt",
          right: 10,
          then: [{ type: "transform", template: "big" }],
          else: [{ type: "transform", template: "small" }],
        },
      ]),
      { n: 1 },
      OPTS
    );
    expect(result.steps[1]?.output_preview).toContain('"branch":"else"');
    expect(result.output).toBe("small");
  });

  it("supports empty branches without overwriting output", async () => {
    const result = await runDefinition(
      def([
        trigger,
        { type: "transform", template: "value" },
        {
          type: "condition",
          left: "{{input.x}}",
          op: "exists",
          right: null,
          then: [],
          else: [],
        },
      ]),
      { x: 1 },
      OPTS
    );
    expect(result.status).toBe("success");
    expect(result.steps).toHaveLength(3);
    expect(result.output).toBe("value");
  });

  it("supports nested conditions with a continuous index sequence", async () => {
    const result = await runDefinition(
      def([
        trigger,
        {
          type: "condition",
          left: "{{input.n}}",
          op: "gt",
          right: 0,
          then: [
            {
              type: "condition",
              left: "{{input.n}}",
              op: "gt",
              right: 5,
              then: [{ type: "transform", template: "n>5" }],
              else: [{ type: "transform", template: "0<n<=5" }],
            },
          ],
          else: [{ type: "transform", template: "n<=0" }],
        },
      ]),
      { n: 3 },
      OPTS
    );
    expect(result.status).toBe("success");
    expect(result.steps.map((s) => s.index)).toEqual([0, 1, 2, 3]);
    expect(result.output).toBe("0<n<=5");
  });

  it("a failing branch step fails the run and stops execution", async () => {
    const result = await runDefinition(
      def([
        trigger,
        {
          type: "condition",
          left: "{{input.n}}",
          op: "gt",
          right: 0,
          then: [
            { type: "transform", template: "{{input.absent}}" },
            { type: "transform", template: "never" },
          ],
          else: [],
        },
        { type: "transform", template: "also never" },
      ]),
      { n: 1 },
      OPTS
    );
    expect(result.status).toBe("failed");
    expect(result.error).toMatch(/unresolved reference/);
    expect(result.steps).toHaveLength(3);
    expect(result.steps[2]?.ok).toBe(false);
    expect(result.steps.some((s) => s.output_preview.includes("never"))).toBe(false);
  });
});

describe("runDefinition: max steps guard", () => {
  function manyNodes(count: number): Node[] {
    return [
      { type: "trigger", trigger: "manual" },
      ...Array.from({ length: count }, (_, i) => ({
        type: "transform" as const,
        template: `step-${i}`,
      })),
    ];
  }

  it("fails when the definition exceeds maxSteps", async () => {
    const result = await runDefinition(def(manyNodes(30)), {}, { maxSteps: 20 });
    expect(result.status).toBe("failed");
    expect(result.error).toMatch(/max steps exceeded.*20/);
    // The trigger plus 19 transforms executed; the guard stopped the 21st.
    expect(result.steps).toHaveLength(20);
    expect(result.steps.every((s) => s.ok)).toBe(true);
  });

  it("uses the default limit of 20 when no option is given", async () => {
    const result = await runDefinition(def(manyNodes(20)), {});
    expect(result.status).toBe("failed");
    expect(result.error).toMatch(/max steps exceeded/);
  });

  it("counts branch nodes toward the limit", async () => {
    const result = await runDefinition(
      def([
        { type: "trigger", trigger: "manual" },
        {
          type: "condition",
          left: "{{input.n}}",
          op: "exists",
          right: null,
          then: manyNodes(25).slice(1),
          else: [],
        },
      ]),
      { n: 1 },
      { maxSteps: 10 }
    );
    expect(result.status).toBe("failed");
    expect(result.error).toMatch(/max steps exceeded.*10/);
    expect(result.steps).toHaveLength(10);
  });
});

describe("runDefinition: output previews", () => {
  it("truncates long outputs to ~500 chars", async () => {
    const long = "x".repeat(2000);
    const result = await runDefinition(
      def([
        { type: "trigger", trigger: "manual" },
        { type: "transform", template: "{{input.long}}" },
      ]),
      { long },
      OPTS
    );
    const preview = result.steps[1]?.output_preview ?? "";
    expect(preview.length).toBeLessThanOrEqual(500);
    expect(preview.endsWith("...")).toBe(true);
    expect(outputPreview(long).length).toBeLessThanOrEqual(500);
  });
});
