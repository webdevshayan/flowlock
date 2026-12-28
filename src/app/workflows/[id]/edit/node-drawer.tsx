"use client";

/**
 * Config drawer for the selected canvas node: renders the kind's fields,
 * writes changes straight into node data, and offers delete. Triggers show
 * their public endpoint / run instructions instead of editable fields.
 */

import { kindMeta, type FieldDef } from "./node-catalog";
import type { GraphNodeKind } from "@/lib/graph";
import type { FLNodeData } from "./editor-types";

interface Props {
  nodeId: string;
  kind: GraphNodeKind;
  config: Record<string, string>;
  webhookPath: string | null;
  webhookOrigin: string;
  isTriggerNode: boolean;
  canDelete: boolean;
  onChange: (nodeId: string, key: string, value: string) => void;
  onDelete: (nodeId: string) => void;
  onClose: () => void;
}

function FieldRow({
  field,
  value,
  onChange,
}: {
  field: FieldDef;
  value: string;
  onChange: (value: string) => void;
}) {
  const inputClass = `fl-input${field.mono ? " fl-input-mono" : ""}`;
  return (
    <label className="fl-field">
      <span className="fl-field-label">{field.label}</span>
      {field.type === "select" ? (
        <select className={inputClass} value={value} onChange={(event) => onChange(event.target.value)}>
          {(field.options ?? []).map((option) => (
            <option key={option} value={option}>
              {option}
            </option>
          ))}
        </select>
      ) : field.type === "textarea" ? (
        <textarea
          className={inputClass}
          rows={4}
          spellCheck={false}
          placeholder={field.placeholder}
          value={value}
          onChange={(event) => onChange(event.target.value)}
        />
      ) : (
        <input
          className={inputClass}
          type={field.type === "number" ? "number" : "text"}
          spellCheck={false}
          placeholder={field.placeholder}
          value={value}
          onChange={(event) => onChange(event.target.value)}
        />
      )}
      {field.help !== undefined ? <span className="fl-field-help">{field.help}</span> : null}
    </label>
  );
}

export default function NodeDrawer({
  nodeId,
  kind,
  config,
  webhookPath,
  webhookOrigin,
  isTriggerNode,
  canDelete,
  onChange,
  onDelete,
  onClose,
}: Props) {
  const meta = kindMeta(kind);

  return (
    <aside className="fl-drawer" aria-label={`${meta.label} node settings`}>
      <div className="fl-drawer-head">
        <span className="fl-node-kind" style={{ color: meta.accent }}>
          {meta.label}
        </span>
        <span className="mono muted">{nodeId}</span>
        <button type="button" className="text-button" onClick={onClose}>
          close
        </button>
      </div>

      <p className="fl-drawer-desc muted">{meta.summary}</p>

      {isTriggerNode ? (
        <div className="fl-trigger-info">
          {kind === "webhook" ? (
            <>
              <span className="fl-field-label">Public endpoint</span>
              <code className="fl-webhook-url mono">POST {webhookOrigin}{webhookPath}</code>
              <p className="fl-field-help muted">
                The request body becomes the run input (JSON parsed; anything else wrapped as
                {" "}
                {"{raw: \"...\"}"}). Listening 24/7 while this revision is deployed.
              </p>
            </>
          ) : null}
          {kind === "manual" ? (
            <p className="fl-field-help muted">
              Trigger it from the workflow page (&quot;Run now&quot;), the editor&apos;s
              &quot;Run latest&quot; button, or POST /api/workflows/{"{id}"}/runs.
            </p>
          ) : null}
          {kind === "schedule" ? (
            <p className="fl-field-help muted">
              Set exactly one of the two fields below. Runs fire when the every-minute tick
              endpoint is hit — Vercel cron or any external pinger pointed at
              POST /api/scheduler/tick keeps it listening 24/7.
            </p>
          ) : null}
        </div>
      ) : null}

      {meta.fields.length > 0 ? (
        <div className="fl-fields">
          {meta.fields.map((field) => (
            <FieldRow
              key={field.key}
              field={field}
              value={config[field.key] ?? ""}
              onChange={(value) => onChange(nodeId, field.key, value)}
            />
          ))}
        </div>
      ) : null}

      {meta.fields.length === 0 && !isTriggerNode ? (
        <p className="muted fl-field-help">This step has no settings.</p>
      ) : null}

      <div className="fl-drawer-footer">
        {canDelete ? (
          <button type="button" className="text-button fl-delete" onClick={() => onDelete(nodeId)}>
            Delete node
          </button>
        ) : (
          <span className="muted fl-field-help">Triggers cannot be deleted — replace the kind instead.</span>
        )}
      </div>
    </aside>
  );
}

export type { FLNodeData };
