import type { Metadata } from "next";
import type { ReactNode } from "react";
import Link from "next/link";
import "./globals.css";
import { devStorePath, storageMode } from "@/lib/storage";
import { getCurrentUser } from "@/lib/session-server";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Flowlock",
  description: "Workflow automation you can read but can't touch.",
};

const jsonLd = {
  "@context": "https://schema.org",
  "@graph": [
    {
      "@type": "WebSite",
      name: "Flowlock",
      url: "https://flowlock-shayan.vercel.app",
      description: "Workflow automation you can read but can't touch.",
    },
    {
      "@type": "SoftwareApplication",
      name: "Flowlock",
      url: "https://flowlock-shayan.vercel.app",
      description:
        "Immutable-by-design workflow automation: an edit is a new revision and every run is audited against the exact revision that produced it.",
    },
  ],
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

async function HeaderSession(): Promise<ReactNode> {
  const user = await getCurrentUser();
  if (user === null) {
    return (
      <span className="header-session">
        <Link href="/signin">sign in</Link>
      </span>
    );
  }
  return (
    <span className="header-session">
      <span className="muted">{user.email}</span>
      {/* Plain HTML form post: the signout route clears the cookie and
          redirects (303) back to /signin. */}
      <form action="/api/auth/signout" method="post" className="inline-form">
        <button type="submit" className="text-button">Sign out</button>
      </form>
    </span>
  );
}

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd) }}
        />
        <header className="site-header">
          <Link href="/" className="brand">
            flowlock
          </Link>
          <nav>
            <Link href="/">home</Link>
            <Link href="/workflows">workflows</Link>
          </nav>
          <HeaderSession />
        </header>
        <StorageBanner />
        <main>{children}</main>
        <footer className="site-footer">
          flowlock v0.2 — every workflow is readable, none is editable.
        </footer>
      </body>
    </html>
  );
}
