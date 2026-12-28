import type { Metadata } from "next";
import type { ReactNode } from "react";
import Link from "next/link";
import "./globals.css";
import { devStorePath, storageMode } from "@/lib/storage";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "flowlock",
  description: "Workflow automation you can read but can't touch.",
};

function StorageBanner(): ReactNode {
  if (storageMode() !== "jsonl") return null;
  return (
    <div className="banner" role="note">
      <strong>Fallback storage active.</strong> TURSO_DATABASE_URL and TURSO_AUTH_TOKEN are not
      set, so data lives in the dev JSONL file at <code>{devStorePath()}</code>. Set both
      variables (see .env.example) to use Turso.
    </div>
  );
}

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <header className="site-header">
          <Link href="/" className="brand">
            flowlock
          </Link>
          <nav>
            <Link href="/">home</Link>
            <Link href="/workflows">workflows</Link>
          </nav>
        </header>
        <StorageBanner />
        <main>{children}</main>
        <footer className="site-footer">
          flowlock v0.1 — every workflow is readable, none is editable.
        </footer>
      </body>
    </html>
  );
}
