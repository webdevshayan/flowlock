"use client";

/**
 * The flowlock visual editor: a React Flow canvas with a drag-and-drop
 * palette, per-node config drawer, one-click deploy (compile graph ->
 * append an immutable revision) and run-with-badges (run the deployed
 * revision and pin every audit step onto its canvas node).
 *
 * The immutability contract is kept intact: editing happens on the canvas,
 * "Deploy" appends a new revision, and "Run latest" executes the deployed
 * revision — never an in-memory draft.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  Background,
  BackgroundVariant,
  Controls,
  MiniMap,
  ReactFlow,
  ReactFlowProvider,
  addEdge,
  useEdgesState,
  useNodesState,
  useReactFlow,
  type Connection,
  type Edge,
  type EdgeChange,
  type NodeChange,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";

import FlowNode from "./flow-node";
import NodeDrawer from "./node-drawer";
import { GROUP_LABELS, GROUP_ORDER, KIND_ID_PREFIX, NODE_CATALOG, kindMeta } from "./node-catalog";
import type { FLNodeType } from "./editor-types";
import {
  definitionToGraph,
  executionOrderNodeIds,
  graphToDefinition,
  type GraphEdgeSpec,
  type GraphNodeKind,
  type GraphNodeSpec,
  type LayoutMap,
} from "@/lib/graph";
import type { Definition, StepLogEntry } from "@/lib/schema";

const nodeTypes = { fl: FlowNode };

const GRAPH_KINDS: readonly GraphNodeKind[] = NODE_CATALOG.map((meta) => meta.kind);

function newEdgeId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `e_${crypto.randomUUID()}`;
  }
  return `e_${Math.random().toString(36).slice(2)}`;
}

interface StarterGraph {
  nodes: GraphNodeSpec[];
  edges: GraphEdgeSpec[];
  positions: LayoutMap;
}

function starterGraph(): StarterGraph {
  return {
    nodes: [
      { id: "manual_1", kind: "manual", config: {} },
      { id: "transform_1", kind: "transform", config: { template: "hello {{input.name}}" } },
    ],
    edges: [{ source: "manual_1", target: "transform_1" }],
    positions: { manual_1: { x: 0, y: 0 }, transform_1: { x: 0, y: 150 } },
  };
}

interface RunResult {
  id: string;
  status: string;
  steps: StepLogEntry[];
  error: string | null;
}

export interface GraphEditorProps {
  workflowId: string;
  name: string;
  origin: string;
  initialDefinition: Definition | null;
  initialLayout: LayoutMap;
  latestRev: number | null;
  loadWarning: string | null;
}

export default function GraphEditor(props: GraphEditorProps) {
  return (
    <ReactFlowProvider>
      <EditorInner {...props} />
    </ReactFlowProvider>
  );
}

function EditorInner({
  workflowId,
  name,
  origin,
  initialDefinition,
  initialLayout,
  latestRev: initialLatestRev,
  loadWarning,
}: GraphEditorProps) {
  const router = useRouter();
  const { screenToFlowPosition } = useReactFlow();

  const webhookPath = `/api/hooks/${workflowId}`;

  const initialGraph = useMemo<StarterGraph>(() => {
    if (initialDefinition === null) return starterGraph();
    try {
      const graph = definitionToGraph(initialDefinition, workflowId);
      for (const node of graph.nodes) {
        const saved = initialLayout[node.id];
        if (saved !== undefined) graph.positions[node.id] = saved;
      }
      return graph;
    } catch {
      return starterGraph();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const initialRfNodes = useMemo<FLNodeType[]>(
    () =>
      initialGraph.nodes.map((spec) => ({
        id: spec.id,
        type: "fl" as const,
        position: initialGraph.positions[spec.id] ?? { x: 0, y: 0 },
        data: {
          kind: spec.kind,
          config: { ...spec.config },
          ...(spec.kind === "webhook" ? { webhookPath } : {}),
        },
      })),
    [initialGraph, webhookPath]
  );
  const initialRfEdges = useMemo<Edge[]>(
    () =>
      initialGraph.edges.map((edge) => ({
        id: newEdgeId(),
        source: edge.source,
        target: edge.target,
        sourceHandle: edge.sourceHandle,
        ...(edge.sourceHandle !== undefined ? { label: edge.sourceHandle } : {}),
      })),
    [initialGraph]
  );

  const [nodes, setNodes, onNodesChange] = useNodesState<FLNodeType>(initialRfNodes);
  const [edges, setEdges, onEdgesChange] = useEdgesState(initialRfEdges);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState<"deploy" | "run" | null>(null);
  const [error, setError] = useState<string | null>(loadWarning);
  const [notice, setNotice] = useState<string | null>(null);
  const [latestRev, setLatestRev] = useState<number | null>(initialLatestRev);
  const [latestDefinition, setLatestDefinition] = useState<Definition | null>(initialDefinition);
  const [run, setRun] = useState<RunResult | null>(null);
  const [resultsOpen, setResultsOpen] = useState(false);

  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const nodesRef = useRef<FLNodeType[]>(nodes);
  const edgesRef = useRef<Edge[]>(edges);
  useEffect(() => {
    nodesRef.current = nodes;
    edgesRef.current = edges;
  }, [nodes, edges]);

  // --- canvas mutations ------------------------------------------------------

  const addNode = useCallback(
    (kind: GraphNodeKind, position: { x: number; y: number }) => {
      const existing = new Set(nodesRef.current.map((node) => node.id));
      let index = 1;
      while (existing.has(`${KIND_ID_PREFIX[kind]}_${index}`)) index += 1;
      const id = `${KIND_ID_PREFIX[kind]}_${index}`;
      const meta = kindMeta(kind);
      const newNode: FLNodeType = {
        id,
        type: "fl",
        position,
        data: {
          kind,
          config: { ...meta.defaults },
          ...(kind === "webhook" ? { webhookPath } : {}),
        },
      };
      setNodes((current) => [...current, newNode]);
      setSelectedId(id);
      setDirty(true);
      setNotice(null);
    },
    [setNodes, webhookPath]
  );

  const onDrop = useCallback(
    (event: React.DragEvent<HTMLDivElement>) => {
      event.preventDefault();
      const kind = event.dataTransfer.getData("application/flowlock-node");
      if (kind === "" || !(GRAPH_KINDS as readonly string[]).includes(kind)) return;
      const position = screenToFlowPosition({ x: event.clientX, y: event.clientY });
      addNode(kind as GraphNodeKind, position);
    },
    [addNode, screenToFlowPosition]
  );

  const onDragOver = useCallback((event: React.DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
  }, []);

  const addFromPalette = useCallback(
    (kind: GraphNodeKind) => {
      const rect = wrapperRef.current?.getBoundingClientRect();
      const center =
        rect !== undefined
          ? screenToFlowPosition({
              x: rect.left + rect.width / 2,
              y: rect.top + rect.height / 2,
            })
          : { x: 0, y: 0 };
      const jitter = () => (Math.random() - 0.5) * 140;
      addNode(kind, { x: center.x + jitter(), y: center.y + jitter() });
    },
    [addNode, screenToFlowPosition]
  );

  const onConnect = useCallback(
    (connection: Connection) => {
      setEdges((current) =>
        addEdge(
          {
            ...connection,
            id: newEdgeId(),
            ...(connection.sourceHandle !== undefined && connection.sourceHandle !== null
              ? { label: connection.sourceHandle }
              : {}),
          } as Edge,
          current
        )
      );
      setDirty(true);
      setNotice(null);
    },
    [setEdges]
  );

  const isValidConnection = useCallback((connection: Connection | Edge) => {
    const { source, target, sourceHandle } = connection;
    if (source === undefined || target === undefined || source === target) return false;
    const targetNode = nodesRef.current.find((node) => node.id === target);
    if (targetNode === undefined || targetNode.data.kind === "webhook" || targetNode.data.kind === "manual" || targetNode.data.kind === "schedule") {
      return false; // triggers cannot receive connections
    }
    const incoming = edgesRef.current.filter((edge) => edge.target === target);
    if (incoming.length >= 1) return false; // no fan-in merges
    const sourceNode = nodesRef.current.find((node) => node.id === source);
    if (sourceNode === undefined) return false;
    const outgoing = edgesRef.current.filter((edge) => edge.source === source);
    if (sourceNode.data.kind === "condition") {
      if (sourceHandle !== "then" && sourceHandle !== "else") return false;
      if (outgoing.some((edge) => edge.sourceHandle === sourceHandle && edge.target !== target)) {
        return false; // each branch handle connects to exactly one node
      }
      return true;
    }
    return outgoing.length === 0; // only condition nodes branch
  }, []);

  const onNodesChangeWrapped = useCallback(
    (changes: NodeChange<FLNodeType>[]) => {
      onNodesChange(changes);
      if (changes.some((change) => change.type !== "select" && change.type !== "dimensions")) {
        setDirty(true);
      }
    },
    [onNodesChange]
  );

  const onEdgesChangeWrapped = useCallback(
    (changes: EdgeChange[]) => {
      onEdgesChange(changes);
      if (changes.some((change) => change.type !== "select")) setDirty(true);
    },
    [onEdgesChange]
  );

  const handleConfigChange = useCallback(
    (nodeId: string, key: string, value: string) => {
      setNodes((current) =>
        current.map((node) =>
          node.id === nodeId
            ? { ...node, data: { ...node.data, config: { ...node.data.config, [key]: value } } }
            : node
        )
      );
      setDirty(true);
    },
    [setNodes]
  );

  const handleDeleteNode = useCallback(
    (nodeId: string) => {
      setNodes((current) => current.filter((node) => node.id !== nodeId));
      setEdges((current) => current.filter((edge) => edge.source !== nodeId && edge.target !== nodeId));
      setSelectedId(null);
      setDirty(true);
    },
    [setNodes, setEdges]
  );

  const onSelectionChange = useCallback(({ nodes: selected }: { nodes: FLNodeType[] }) => {
    setSelectedId(selected.length > 0 ? (selected[0]?.id ?? null) : null);
  }, []);

  // --- layout autosave ---------------------------------------------------------

  const positionSignature = useMemo(
    () =>
      JSON.stringify(
        nodes
          .map((node) => ({ id: node.id, x: Math.round(node.position.x), y: Math.round(node.position.y) }))
          .sort((a, b) => (a.id < b.id ? -1 : 1))
      ),
    [nodes]
  );
  const layoutBaselineRef = useRef<string | null>(null);
  useEffect(() => {
    if (layoutBaselineRef.current === null) {
      layoutBaselineRef.current = positionSignature;
      return;
    }
    if (positionSignature === layoutBaselineRef.current) return;
    const timer = setTimeout(async () => {
      layoutBaselineRef.current = positionSignature;
      const layout: LayoutMap = {};
      for (const node of nodesRef.current) {
        layout[node.id] = { x: Math.round(node.position.x), y: Math.round(node.position.y) };
      }
      try {
        await fetch(`/api/workflows/${workflowId}/layout`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ layout }),
        });
      } catch {
        // Layout persistence is best-effort UI state; ignore transient failures.
      }
    }, 700);
    return () => clearTimeout(timer);
  }, [positionSignature, workflowId]);

  // --- deploy / run --------------------------------------------------------------

  const clearBadges = useCallback(() => {
    setNodes((current) =>
      current.map((node) => ({ ...node, data: { ...node.data, badge: undefined } }))
    );
  }, [setNodes]);

  const deploy = useCallback(async () => {
    setError(null);
    setNotice(null);
    setBusy("deploy");
    try {
      const nodeSpecs: GraphNodeSpec[] = nodesRef.current.map((node) => ({
        id: node.id,
        kind: node.data.kind,
        config: node.data.config,
      }));
      const edgeSpecs: GraphEdgeSpec[] = edgesRef.current.map((edge) => ({
        source: edge.source,
        target: edge.target,
        sourceHandle: edge.sourceHandle ?? undefined,
      }));
      const compiled = graphToDefinition(nodeSpecs, edgeSpecs);
      const response = await fetch(`/api/workflows/${workflowId}/revisions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ definition: compiled.definition, note: "deployed from the visual editor" }),
      });
      const payload = (await response.json().catch(() => null)) as
        | { revision?: { rev?: number }; error?: string }
        | null;
      if (!response.ok) {
        setError(payload?.error ?? `deploy failed (${response.status})`);
        return;
      }
      const rev = typeof payload?.revision?.rev === "number" ? payload.revision.rev : null;
      setLatestDefinition(compiled.definition);
      if (rev !== null) setLatestRev(rev);
      setDirty(false);
      clearBadges();
      setRun(null);
      setResultsOpen(false);
      setNotice(
        rev !== null
          ? `Revision ${rev} deployed — previous revisions are untouched.`
          : "Deployed a new revision."
      );
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }, [clearBadges, router, workflowId]);

  const runLatest = useCallback(async () => {
    if (latestRev === null || latestDefinition === null || dirty) return;
    setError(null);
    setNotice(null);
    setBusy("run");
    try {
      const response = await fetch(`/api/workflows/${workflowId}/runs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ input: {} }),
      });
      const payload = (await response.json().catch(() => null)) as
        | { run?: { id?: string; status?: string; steps?: StepLogEntry[]; error?: string | null }; error?: string }
        | null;
      const runPayload = payload?.run;
      if (!response.ok || runPayload === undefined || typeof runPayload.id !== "string") {
        setError(payload?.error ?? `run failed (${response.status})`);
        return;
      }
      const result: RunResult = {
        id: runPayload.id,
        status: runPayload.status ?? "unknown",
        steps: Array.isArray(runPayload.steps) ? runPayload.steps : [],
        error: runPayload.error ?? null,
      };
      // Pin each audit step onto its canvas node, in the engine's log order.
      const order = executionOrderNodeIds(latestDefinition);
      const badgeMap = new Map<string, "ok" | "error">();
      result.steps.forEach((step, index) => {
        const nodeId = order[index];
        if (nodeId !== undefined) badgeMap.set(nodeId, step.ok ? "ok" : "error");
      });
      setNodes((current) =>
        current.map((node) => ({
          ...node,
          data: { ...node.data, badge: badgeMap.get(node.id) },
        }))
      );
      setRun(result);
      setResultsOpen(true);
      if (result.status !== "success" && result.error !== null) {
        setError(result.error);
      } else {
        setNotice(
          result.status === "success"
            ? "Run finished — green badges mean the step succeeded. Full audit below."
            : `Run ${result.status} — see the audit trail for the failing step.`
        );
      }
    } catch {
      setError("network error — is the server running?");
    } finally {
      setBusy(null);
    }
  }, [dirty, latestDefinition, latestRev, setNodes, workflowId]);

  // --- render ---------------------------------------------------------------------

  const selectedNode = selectedId !== null ? nodes.find((node) => node.id === selectedId) ?? null : null;
  const runInProgress = busy !== null;
  const badgeCount = nodes.filter((node) => node.data.badge !== undefined).length;

  return (
    <div className="editor-page">
      <div className="editor-toolbar">
        <a href={`/workflows/${workflowId}`} className="fl-back">
          ← {name}
        </a>
        <span className="fl-rev muted">
          {latestRev !== null ? `rev ${latestRev} deployed` : "no revisions deployed"}
          {dirty ? " · unsaved canvas changes" : ""}
        </span>
        <span className="fl-actions">
          {badgeCount > 0 ? (
            <button type="button" className="text-button" onClick={clearBadges}>
              Clear badges
            </button>
          ) : null}
          <button
            type="button"
            className="text-button"
            onClick={runLatest}
            disabled={latestRev === null || latestDefinition === null || dirty || runInProgress}
            title={
              latestRev === null
                ? "Deploy the workflow first"
                : dirty
                  ? "Deploy your changes first — runs execute the deployed revision"
                  : "Run the deployed revision with an empty input"
            }
          >
            {busy === "run" ? "Running…" : "Run latest"}
          </button>
          <button
            type="button"
            className="fl-primary"
            onClick={deploy}
            disabled={runInProgress}
            title="Compile the canvas into the next immutable revision"
          >
            {busy === "deploy" ? "Deploying…" : "Deploy changes"}
          </button>
        </span>
      </div>

      {error !== null || notice !== null ? (
        <div className="editor-messages">
          {error !== null ? (
            <p className="error-box">
              {error}
              <button
                type="button"
                className="text-button fl-dismiss"
                onClick={() => setError(null)}
              >
                dismiss
              </button>
            </p>
          ) : null}
          {notice !== null ? (
            <p className="notice">
              {notice}
              <button
                type="button"
                className="text-button fl-dismiss"
                onClick={() => setNotice(null)}
              >
                dismiss
              </button>
            </p>
          ) : null}
        </div>
      ) : null}

      <div className="editor-body">
        <aside className="editor-palette" aria-label="Node palette">
          <p className="fl-palette-hint muted">
            Drag a card onto the canvas (or click it). Connect one node to the next; Delete
            removes the selection.
          </p>
          {GROUP_ORDER.map((group) => (
            <div key={group} className="fl-palette-group">
              <h3 className="fl-palette-group-title">{GROUP_LABELS[group]}</h3>
              {NODE_CATALOG.filter((meta) => meta.group === group).map((meta) => (
                <div
                  key={meta.kind}
                  role="button"
                  tabIndex={0}
                  className="fl-palette-item"
                  draggable
                  onDragStart={(event) => {
                    event.dataTransfer.setData("application/flowlock-node", meta.kind);
                    event.dataTransfer.effectAllowed = "copy";
                  }}
                  onClick={() => addFromPalette(meta.kind)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      addFromPalette(meta.kind);
                    }
                  }}
                >
                  <span className="fl-palette-row">
                    <span className="fl-palette-dot" style={{ background: meta.accent }} />
                    <span className="fl-palette-label">{meta.label}</span>
                  </span>
                  <span className="fl-palette-help muted">{meta.summary}</span>
                </div>
              ))}
            </div>
          ))}
        </aside>

        <div className="editor-canvas" ref={wrapperRef} onDrop={onDrop} onDragOver={onDragOver}>
          <ReactFlow
            nodes={nodes}
            edges={edges}
            nodeTypes={nodeTypes}
            onNodesChange={onNodesChangeWrapped}
            onEdgesChange={onEdgesChangeWrapped}
            onConnect={onConnect}
            isValidConnection={isValidConnection}
            onSelectionChange={onSelectionChange}
            deleteKeyCode={["Backspace", "Delete"]}
            fitView
            fitViewOptions={{ padding: 0.3 }}
            minZoom={0.2}
          >
            <Background variant={BackgroundVariant.Dots} gap={24} size={1} />
            <Controls />
            <MiniMap pannable zoomable className="fl-minimap" />
          </ReactFlow>

          {selectedNode !== null ? (
            <NodeDrawer
              nodeId={selectedNode.id}
              kind={selectedNode.data.kind}
              config={selectedNode.data.config}
              webhookPath={webhookPath}
              webhookOrigin={origin}
              isTriggerNode={selectedNode.data.kind === "webhook" || selectedNode.data.kind === "manual" || selectedNode.data.kind === "schedule"}
              canDelete
              onChange={handleConfigChange}
              onDelete={handleDeleteNode}
              onClose={() => setSelectedId(null)}
            />
          ) : null}

          {run !== null && resultsOpen ? (
            <section className="fl-results" aria-label="Run results">
              <div className="fl-results-head">
                <strong>Run audit</strong>
                <span className={run.status === "success" ? "badge badge-ok" : "badge badge-bad"}>
                  {run.status}
                </span>
                <a href={`/runs/${run.id}`}>full audit trail →</a>
                <button type="button" className="text-button" onClick={() => setResultsOpen(false)}>
                  close
                </button>
              </div>
              {run.error !== null ? <p className="error-inline">{run.error}</p> : null}
              {run.steps.length === 0 ? (
                <p className="muted">No steps recorded.</p>
              ) : (
                <ol className="fl-steps">
                  {run.steps.map((step) => (
                    <li key={step.index} className="fl-step">
                      <span className={step.ok ? "badge badge-ok" : "badge badge-bad"}>
                        {step.ok ? "ok" : "error"}
                      </span>
                      <span className="mono">{step.type}</span>
                      <span className="muted">{step.ms}ms</span>
                      {step.error !== undefined ? (
                        <span className="error-inline">{step.error}</span>
                      ) : (
                        <details className="fl-step-output">
                          <summary>output</summary>
                          <pre>{step.output_preview}</pre>
                        </details>
                      )}
                    </li>
                  ))}
                </ol>
              )}
            </section>
          ) : null}
        </div>
      </div>
    </div>
  );
}
