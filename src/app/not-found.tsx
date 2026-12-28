import Link from "next/link";

export default function NotFound() {
  return (
    <article>
      <h1>Not found</h1>
      <p className="muted">No workflow, revision or run exists at this address.</p>
      <p>
        <Link href="/workflows">Back to workflows</Link>
      </p>
    </article>
  );
}
