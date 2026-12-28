/**
 * Editor client types (shared by the canvas node, drawer and editor shell).
 * Kept in a separate module so the React Flow generic can be imported
 * without pulling the editor component graph into server code.
 */

import type { Node } from "@xyflow/react";
import type { GraphNodeKind } from "@/lib/graph";

export interface FLNodeData extends Record<string, unknown> {
  kind: GraphNodeKind;
  config: Record<string, string>;
  /** Set on webhook nodes: the workflow's public endpoint path. */
  webhookPath?: string;
  /** Last run status for this node, from the audit log mapping. */
  badge?: "ok" | "error";
}

export type FLNodeType = Node<FLNodeData, "fl">;
