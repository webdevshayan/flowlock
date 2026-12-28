"use client";

/**
 * "Start in visual editor": creates an empty workflow and opens the
 * drag-and-drop canvas for it. The workflow starts with no revisions;
 * deploying happens from the editor.
 */

import { useState } from "react";
import { useRouter } from "next/navigation";

export default function StartVisualForm() {
  const router = useRouter();
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function onSubmit(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const trimmed = name.trim();
    if (trimmed === "") {
      setError("give the workflow a name first");
      return;
    }
    setError(null);
    setBusy(true);
    try {
      const response = await fetch("/api/workflows", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: trimmed }),
      });
      const payload = (await response.json().catch(() => null)) as
        | { workflow?: { id?: string }; error?: string }
        | null;
      const workflowId = payload?.workflow?.id;
      if (response.ok && typeof workflowId === "string") {
        router.push(`/workflows/${workflowId}/edit`);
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
    <form className="form" onSubmit={onSubmit}>
      <label htmlFor="visual-name">Workflow name</label>
      <input
        id="visual-name"
        name="name"
        type="text"
        placeholder="e.g. nightly backup ping"
        value={name}
        onChange={(event) => setName(event.target.value)}
      />
      <button type="submit" disabled={busy}>
        {busy ? "Creating…" : "Start in visual editor"}
      </button>
      {error !== null ? <p className="error-inline">{error}</p> : null}
    </form>
  );
}
