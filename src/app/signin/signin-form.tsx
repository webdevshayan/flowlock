"use client";

/**
 * Sign-in / create-account form. One form, mode toggled with the links below
 * it (or ?mode=register on the page). Inline error text only — no images, no
 * icons. After success the browser follows the page's `next` path (or
 * /workflows); register signs the user in, so both paths land on the app.
 */

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";

type Mode = "signin" | "register";

interface Props {
  initialMode: Mode;
  nextPath: string;
}

export default function SignInForm({ initialMode, nextPath }: Props) {
  const router = useRouter();
  const [mode, setMode] = useState<Mode>(initialMode);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function onSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const endpoint = mode === "register" ? "/api/auth/register" : "/api/auth/signin";
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email, password }),
      });
      if (response.ok) {
        // Refresh server components (header shows the email) then navigate.
        router.replace(nextPath);
        router.refresh();
        return;
      }
      const payload = (await response.json().catch(() => null)) as { error?: string } | null;
      setError(payload?.error ?? `request failed (${response.status})`);
    } catch {
      setError("network error — is the server running?");
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <form onSubmit={onSubmit} className="form">
        <label htmlFor="email">Email</label>
        <input
          id="email"
          name="email"
          type="email"
          autoComplete="email"
          required
          value={email}
          onChange={(event) => setEmail(event.target.value)}
          placeholder="you@example.com"
        />
        <label htmlFor="password">Password {mode === "register" ? "(at least 10 characters)" : ""}</label>
        <input
          id="password"
          name="password"
          type="password"
          autoComplete={mode === "register" ? "new-password" : "current-password"}
          required
          value={password}
          onChange={(event) => setPassword(event.target.value)}
        />
        {error !== null ? (
          <p className="error-inline" role="alert">
            {error}
          </p>
        ) : null}
        <button type="submit" disabled={busy}>
          {busy ? "Working…" : mode === "register" ? "Create account" : "Sign in"}
        </button>
      </form>
      <p className="mode-toggle">
        {mode === "signin" ? (
          <a
            href="#create-account"
            onClick={(event) => {
              event.preventDefault();
              setMode("register");
              setError(null);
            }}
          >
            Need an account? Create one
          </a>
        ) : (
          <a
            href="#sign-in"
            onClick={(event) => {
              event.preventDefault();
              setMode("signin");
              setError(null);
            }}
          >
            Already have an account? Sign in
          </a>
        )}
      </p>
    </>
  );
}
