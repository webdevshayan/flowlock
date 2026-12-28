"use client";

/**
 * "Run now" text button for manual-trigger workflows: POSTs a run of the
 * latest revision and navigates to the run's audit page.
 */

import { useState } from "react";
import { useRouter } from "next/navigation";

interface Props {
  workflowId: string;
}

export default function RunNowButton({ workflowId }: Props) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function onClick(): Promise<void> {
    setError(null);
    setBusy(true);
    try {
      const response = await fetch(`/api/workflows/${workflowId}/runs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ input: {} }),
      });
      const payload = (await response.json().catch(() => null)) as
        | { run?: { id?: string }; error?: string }
        | null;
      const runId = payload?.run?.id;
      if (response.ok && typeof runId === "string") {
        router.push(`/runs/${runId}`);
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
    <span className="run-now">
      <button type="button" className="text-button" onClick={onClick} disabled={busy}>
        {busy ? "Running…" : "Run now"}
      </button>
      {error !== null ? <span className="error-inline"> {error}</span> : null}
    </span>
  );
}
