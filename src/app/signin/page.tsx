import Link from "next/link";
import { redirect } from "next/navigation";
import { getCurrentUser } from "@/lib/session-server";
import SignInForm from "./signin-form";

export const dynamic = "force-dynamic";

interface PageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

function firstParam(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/**
 * Only follow same-origin relative paths out of `next`: it must start with a
 * single "/" and must not start with "//" (protocol-relative). Anything else
 * falls back to /workflows.
 */
function safeNextPath(value: string | undefined): string {
  if (value === undefined || value === "") return "/workflows";
  if (!value.startsWith("/") || value.startsWith("//")) return "/workflows";
  return value;
}

export default async function SignInPage({ searchParams }: PageProps) {
  const search = await searchParams;
  const nextPath = safeNextPath(firstParam(search["next"]));
  const initialMode = firstParam(search["mode"]) === "register" ? "register" : "signin";

  const user = await getCurrentUser();
  if (user !== null) {
    redirect(nextPath);
  }

  return (
    <article className="narrow">
      <h1>Sign in</h1>
      <p className="muted">
        Workflows are private to their creator. Sign in to build, deploy and inspect your
        automations. Webhook endpoints (<code>POST /api/hooks/&#123;id&#125;</code>) stay public
        so machines can call them.
      </p>
      <SignInForm initialMode={initialMode} nextPath={nextPath} />
      <p className="muted">
        <Link href="/">← home</Link>
      </p>
    </article>
  );
}
