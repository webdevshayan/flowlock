/**
 * Visual-graph compiler tests: graphToDefinition / definitionToGraph
 * round-trips, validation failures, and the execution-order mapping that
 * pins run badges onto canvas nodes.
 */

import { describe, expect, it } from "vitest";
import type { Definition } from "@/lib/schema";
import {
  definitionToGraph,
  executionOrderNodeIds,
  graphToDefinition,
  parseLayout,
  type GraphEdgeSpec,
  type GraphNodeSpec,
} from "@/lib/graph";

function trigger(id = "trigger_1", kind: "webhook" | "manual" | "schedule" = "manual"): GraphNodeSpec {
  return { id, kind, config: kind === "schedule" ? { every: "5" } : {} };
}

function http(id: string, config: Record<string, string> = { url: "https://example.com" }): GraphNodeSpec {
  return { id, kind: "http", config };
}

function condition(id: string, config: Record<string, string> = { left: "{{input.ok}}", op: "eq", right: "true" }): GraphNodeSpec {
  return { id, kind: "condition", config };
}

function transform(id: string, template = "hello"): GraphNodeSpec {
  return { id, kind: "transform", config: { template } };
}

function edge(source: string, target: string, sourceHandle?: string): GraphEdgeSpec {
  return { source, target, ...(sourceHandle !== undefined ? { sourceHandle } : {}) };
}

describe("graphToDefinition", () => {
  it("compiles a linear chain with stable ids", () => {
    const { definition } = graphToDefinition(
      [trigger(), http("http_1"), transform("transform_1")],
      [edge("trigger_1", "http_1"), edge("http_1", "transform_1")]
    );
    expect(definition.nodes).toHaveLength(3);
    expect(definition.nodes[0]).toMatchObject({ type: "trigger", trigger: "manual", id: "trigger_1" });
    expect(definition.nodes[1]).toMatchObject({ type: "http.request", id: "http_1", url: "https://example.com" });
    expect(definition.nodes[2]).toMatchObject({ type: "transform", id: "transform_1", template: "hello" });
  });

  it("compiles condition branches into nested then/else arrays", () => {
    const { definition } = graphToDefinition(
      [
        trigger(),
        condition("condition_1"),
        http("then_1", { url: "https://then.example.com" }),
        transform("else_1"),
      ],
      [
        edge("trigger_1", "condition_1"),
        edge("condition_1", "then_1", "then"),
        edge("condition_1", "else_1", "else"),
      ]
    );
    const conditionNode = definition.nodes[1];
    if (conditionNode === undefined || conditionNode.type !== "condition") {
      throw new Error("expected condition node");
    }
    expect(conditionNode.then).toHaveLength(1);
    expect(conditionNode.then[0]).toMatchObject({ id: "then_1" });
    expect(conditionNode.else).toHaveLength(1);
    expect(conditionNode.else[0]).toMatchObject({ id: "else_1", type: "transform" });
  });

  it("coerces numeric and boolean condition operands", () => {
    const { definition } = graphToDefinition(
      [
        trigger(),
        condition("condition_1", { left: "{{input.count}}", op: "gt", right: "10" }),
        transform("then_1"),
        transform("else_1"),
      ],
      [
        edge("trigger_1", "condition_1"),
        edge("condition_1", "then_1", "then"),
        edge("condition_1", "else_1", "else"),
      ]
    );
    const node = definition.nodes[1];
    if (node === undefined || node.type !== "condition") throw new Error("expected condition");
    expect(node.left).toBe("{{input.count}}");
    expect(node.right).toBe(10);
  });

  it("validates schedule config into a spec", () => {
    const { definition } = graphToDefinition([trigger("trigger_1", "schedule")], []);
    expect(definition.nodes[0]).toMatchObject({ type: "trigger", trigger: "schedule", spec: { every: 5 } });
  });

  it("rejects missing triggers, duplicate triggers and incoming edges to the trigger", () => {
    expect(() => graphToDefinition([http("http_1")], [])).toThrow(/exactly one trigger/);
    expect(() =>
      graphToDefinition([trigger(), trigger("trigger_2")], [edge("trigger_1", "trigger_2")])
    ).toThrow(/exactly one trigger/);
    expect(() => graphToDefinition([trigger(), http("http_1")], [edge("http_1", "trigger_1")])).toThrow(
      /trigger node cannot receive connections/
    );
  });

  it("rejects fan-in, fan-out, unlabelled condition branches and orphans", () => {
    const base = [trigger(), transform("transform_1")];
    expect(() =>
      graphToDefinition([...base, http("http_1"), http("http_2")], [
        edge("trigger_1", "transform_1"),
        edge("transform_1", "http_1"),
        edge("transform_1", "http_2"),
      ])
    ).toThrow(/fans out/);
    expect(() =>
      graphToDefinition([trigger(), http("http_1"), http("http_2"), transform("transform_1")], [
        edge("trigger_1", "http_1"),
        edge("trigger_1", "http_2"),
        edge("http_1", "transform_1"),
        edge("http_2", "transform_1"),
      ])
    ).toThrow(/merging branches/);
    expect(() =>
      graphToDefinition([trigger(), condition("condition_1"), http("http_1")], [
        edge("trigger_1", "condition_1"),
        edge("condition_1", "http_1", "then"),
      ])
    ).toThrow(/exactly two outgoing connections/);
    expect(() =>
      graphToDefinition([trigger(), condition("condition_1"), http("http_1")], [
        edge("trigger_1", "condition_1"),
        edge("condition_1", "http_1"),
      ])
    ).toThrow(/exactly two outgoing connections/);
    expect(() =>
      graphToDefinition([trigger(), transform("transform_1"), http("http_orphan")], [
        edge("trigger_1", "transform_1"),
      ])
    ).toThrow(/not connected/);
  });

  it("rejects cycles with a readable path", () => {
    // A loop detached from the trigger (a loop through a connected chain
    // node always produces fan-in first, which has its own error).
    expect(() =>
      graphToDefinition(
        [trigger(), http("http_1"), transform("transform_1")],
        [edge("http_1", "transform_1"), edge("transform_1", "http_1")]
      )
    ).toThrow(/must not contain loops/);
    expect(() =>
      graphToDefinition(
        [trigger(), http("http_1"), http("http_2"), transform("transform_1")],
        [
          edge("trigger_1", "http_1"),
          edge("http_1", "http_2"),
          edge("http_2", "transform_1"),
          edge("transform_1", "http_2"),
        ]
      )
    ).toThrow(/merging branches/);
  });

  it("validates step configs", () => {
    expect(() =>
      graphToDefinition([trigger(), http("http_1", { url: "not-a-url" })], [edge("trigger_1", "http_1")])
    ).toThrow(/valid URL/);
    expect(() =>
      graphToDefinition([trigger(), http("http_1", { url: "https://x.com", method: "GET", body: "hi" })], [
        edge("trigger_1", "http_1"),
      ])
    ).toThrow(/body is not allowed/);
    expect(() =>
      graphToDefinition([trigger(), http("http_1", { url: "https://x.com", headers: "nope" })], [
        edge("trigger_1", "http_1"),
      ])
    ).toThrow(/JSON object/);
    expect(() => graphToDefinition([trigger(), transform("transform_1", "  ")], [edge("trigger_1", "transform_1")])).toThrow(
      /needs a template/
    );
    expect(() => graphToDefinition([trigger("trigger_1", "schedule")], [])).not.toThrow();
    expect(() =>
      graphToDefinition([trigger("trigger_1", "schedule"), transform("transform_1", "x")], [edge("trigger_1", "transform_1")])
    ).not.toThrow();
    const bad = trigger("trigger_1", "schedule");
    bad.config = { every: "0" };
    expect(() => graphToDefinition([bad], [])).toThrow(/between 1 and 525600/);
    const both = trigger("trigger_1", "schedule");
    both.config = { every: "5", cron: "* * * * *" };
    expect(() => graphToDefinition([both], [])).toThrow(/exactly one of/);
  });
});

describe("definitionToGraph", () => {
  it("decompiles a JSON-deployed definition and assigns graph ids", () => {
    const definition: Definition = {
      nodes: [
        { type: "trigger", trigger: "webhook" },
        { type: "http.request", url: "https://example.com" },
        { type: "transform", template: "done" },
      ],
    };
    const graph = definitionToGraph(definition, "wf");
    expect(graph.nodes.map((node) => node.kind)).toEqual(["webhook", "http", "transform"]);
    expect(graph.edges).toEqual([
      { source: graph.nodes[0]!.id, target: graph.nodes[1]!.id },
      { source: graph.nodes[1]!.id, target: graph.nodes[2]!.id },
    ]);
    // Auto layout: spine flows downward.
    expect(graph.positions[graph.nodes[1]!.id]!.y).toBeGreaterThan(graph.positions[graph.nodes[0]!.id]!.y);
    // Round-trip: the decompiled graph compiles back to the same shape.
    const compiled = graphToDefinition(graph.nodes, graph.edges);
    expect(compiled.definition.nodes).toHaveLength(3);
    expect(compiled.definition.nodes[0]).toMatchObject({ type: "trigger", trigger: "webhook" });
    expect(compiled.definition.nodes[1]).toMatchObject({ type: "http.request", url: "https://example.com" });
  });

  it("decompiles nested conditions with side branches", () => {
    const definition: Definition = {
      nodes: [
        { type: "trigger", trigger: "manual" },
        {
          type: "condition",
          left: "{{input.a}}",
          op: "eq",
          right: 1,
          then: [{ type: "transform", template: "yes" }],
          else: [{ type: "transform", template: "no" }],
        },
      ],
    };
    const graph = definitionToGraph(definition, "wf");
    const condNode = graph.nodes[1]!;
    const thenNode = graph.nodes[2]!;
    const elseNode = graph.nodes[3]!;
    expect(thenNode.config["template"]).toBe("yes");
    expect(elseNode.config["template"]).toBe("no");
    expect(graph.positions[thenNode.id]!.x).toBeGreaterThan(graph.positions[condNode.id]!.x);
    expect(graph.positions[elseNode.id]!.x).toBeLessThan(graph.positions[condNode.id]!.x);
    const handles = graph.edges.map((e) => e.sourceHandle ?? "");
    expect(handles).toContain("then");
    expect(handles).toContain("else");
    // Round-trip preserves branch contents.
    const compiled = graphToDefinition(graph.nodes, graph.edges);
    const cond = compiled.definition.nodes[1];
    if (cond === undefined || cond.type !== "condition") throw new Error("expected condition");
    expect(cond.then[0]).toMatchObject({ template: "yes" });
    expect(cond.else[0]).toMatchObject({ template: "no" });
  });

  it("keeps existing definition ids when they are valid", () => {
    const definition: Definition = {
      nodes: [
        { type: "trigger", trigger: "manual" },
        { type: "transform", template: "hi", id: "custom_id" },
      ],
    };
    const graph = definitionToGraph(definition, "wf");
    expect(graph.nodes[1]!.id).toBe("custom_id");
    const order = executionOrderNodeIds(definition);
    expect(order).toEqual(["custom_id"]);
  });
});

describe("executionOrderNodeIds", () => {
  it("matches the engine step-log order for nested branches", () => {
    const definition: Definition = {
      nodes: [
        { type: "trigger", trigger: "manual", id: "trigger_1" },
        { type: "transform", template: "a", id: "transform_1" },
        {
          type: "condition",
          left: "x",
          op: "eq" as const,
          right: "y",
          then: [{ type: "transform", template: "t", id: "then_1" }],
          else: [{ type: "transform", template: "e", id: "else_1" }],
          id: "condition_1",
        },
      ],
    };
    expect(executionOrderNodeIds(definition)).toEqual([
      "trigger_1",
      "transform_1",
      "condition_1",
      "then_1",
      "else_1",
    ]);
  });
});

describe("parseLayout", () => {
  it("keeps finite positions for valid ids and drops everything else", () => {
    const layout = parseLayout({
      trigger_1: { x: 10, y: -20 },
      http_1: { x: Number.NaN, y: 0 },
      "bad id!": { x: 1, y: 1 },
      transform_1: "nope",
    });
    expect(layout).toEqual({ trigger_1: { x: 10, y: -20 } });
    expect(parseLayout(null)).toEqual({});
    expect(parseLayout("nope")).toEqual({});
  });
});
