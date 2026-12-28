"use client";

/**
 * Custom React Flow node rendered for every flowlock step kind: accent
 * stripe, kind label, live config summary, input/output handles and the
 * per-node run badge. Condition nodes expose two labelled source handles
 * ("then" / "else"); triggers expose no target handle.
 */

import { Handle, Position, type NodeProps } from "@xyflow/react";
import { kindMeta } from "./node-catalog";
import type { FLNodeType } from "./editor-types";

export default function FlowNode({ data, selected }: NodeProps<FLNodeType>) {
  const meta = kindMeta(data.kind);
  const isTrigger = meta.group === "trigger";
  const isCondition = data.kind === "condition";
  const summary = meta.summaryOf(data.config);

  return (
    <div className={`fl-node${selected ? " fl-node-selected" : ""}`}>
      <div className="fl-node-accent" style={{ background: meta.accent }} />
      <div className="fl-node-head">
        <span className="fl-node-kind" style={{ color: meta.accent }}>
          {meta.label}
        </span>
        {data.badge !== undefined ? (
          <span className={`fl-badge ${data.badge === "ok" ? "fl-badge-ok" : "fl-badge-bad"}`}>
            {data.badge}
          </span>
        ) : null}
      </div>
      <div className="fl-node-summary mono">{summary}</div>
      {data.kind === "webhook" && data.webhookPath !== undefined ? (
        <div className="fl-node-path mono">POST {data.webhookPath}</div>
      ) : null}

      {!isTrigger ? (
        <Handle type="target" position={Position.Top} className="fl-handle" isConnectable />
      ) : null}

      {isCondition ? (
        <>
          <Handle
            type="source"
            id="then"
            position={Position.Bottom}
            className="fl-handle fl-handle-then"
            isConnectable
          />
          <Handle
            type="source"
            id="else"
            position={Position.Bottom}
            className="fl-handle fl-handle-else"
            isConnectable
          />
          <span className="fl-branch-label fl-branch-then">then</span>
          <span className="fl-branch-label fl-branch-else">else</span>
        </>
      ) : (
        <Handle type="source" position={Position.Bottom} className="fl-handle" isConnectable />
      )}
    </div>
  );
}
