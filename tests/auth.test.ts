/**
 * Auth contract tests: password hashing, sessions, registration roles and
 * isolation, HTTP auth walls, signout invalidation. All against the JSONL
 * dev store (auth must work identically on both stores; the store-level
 * pieces are exercised through the same Store interface Turso implements).
 */

import { beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { GET as meHandler } from "@/app/api/auth/me/route";
import { POST as registerHandler } from "@/app/api/auth/register/route";
import { POST as signinHandler } from "@/app/api/auth/signin/route";
import { POST as signoutHandler } from "@/app/api/auth/signout/route";
import { GET as listWorkflows, POST as createWorkflow } from "@/app/api/workflows/route";
import { POST as createRun } from "@/app/api/workflows/[id]/runs/route";
import { GET as listRunsHandler } from "@/app/api/workflows/[id]/runs/route";
import { GET as getRunHandler } from "@/app/api/runs/[id]/route";
import { resetStores } from "@/lib/storage";
import { resetRateLimits } from "@/lib/rate-limit";
import {
  hashPassword,
  hashToken,
  newSessionToken,
  SESSION_TTL_MS,
  verifyPassword,
} from "@/lib/auth";
import { getStore } from "@/lib/storage";

const BASE = "http://localhost:3000";

function jsonRequest(method: string, url: string, body?: unknown, cookie?: string): Request {
  return new Request(url, {
    method,
    headers:
      cookie !== undefined
        ? { "content-type": "application/json", cookie }
        : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function cookieFrom(response: Response): string {
  return (response.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
}

async function register(email: string, password: string): Promise<Response> {
  return registerHandler(jsonRequest("POST", `${BASE}/api/auth/register`, { email, password }));
}

async function signin(email: string, password: string): Promise<Response> {
  return signinHandler(jsonRequest("POST", `${BASE}/api/auth/signin`, { email, password }));
}

const manualDefinition = {
  nodes: [
    { type: "trigger", trigger: "manual" },
    { type: "transform", template: "hello {{input.name}}" },
  ],
} as const;

beforeEach(() => {
  const dir = mkdtempSync(path.join(tmpdir(), "flowlock-auth-"));
  process.env["DEV_STORE_PATH"] = path.join(dir, "store.jsonl");
  delete process.env["FLOWLOCK_REGISTRATION"];
  delete process.env["FLOWLOCK_SCHEDULER_SECRET"];
  delete process.env["FLOWLOCK_SIGNIN_RATE_LIMIT"];
  resetStores();
  resetRateLimits();
});

describe("password hashing (scrypt)", () => {
  it("roundtrips: verify(hash(p), p) is true with correct password", async () => {
    const hash = await hashPassword("correct horse battery");
    expect(hash).toMatch(/^scrypt\$16384\$8\$1\$[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+$/);
    expect(await verifyPassword("correct horse battery", hash)).toBe(true);
  });

  it("rejects wrong passwords", async () => {
    const hash = await hashPassword("correct horse battery");
    expect(await verifyPassword("wrong horse battery", hash)).toBe(false);
    expect(await verifyPassword("", hash)).toBe(false);
  });

  it("uses a random salt (same password hashes differently)", async () => {
    const a = await hashPassword("same-password-1");
    const b = await hashPassword("same-password-1");
    expect(a).not.toBe(b);
    expect(await verifyPassword("same-password-1", a)).toBe(true);
    expect(await verifyPassword("same-password-1", b)).toBe(true);
  });

  it("returns false (never throws) for malformed stored hashes", async () => {
    expect(await verifyPassword("whatever-1", "not-a-hash")).toBe(false);
    expect(await verifyPassword("whatever-1", "scrypt$1$1$1$!!!$!!!")).toBe(false);
    expect(await verifyPassword("whatever-1", "")).toBe(false);
  });

  it("rejects passwords shorter than 10 chars at hash time", async () => {
    await expect(hashPassword("short")).rejects.toThrow(/at least 10/);
  });
});

describe("sessions (store layer)", () => {
  it("create + lookup by token hash, reuse across reads", async () => {
    const store = getStore();
    await store.init();
    const user = await store.createUser("session-user@test.dev", "hash", "owner");
    const token = newSessionToken();
    const session = await store.createSession(user.id, hashToken(token), Date.now() + SESSION_TTL_MS);
    const found = await store.getSessionByTokenHash(hashToken(token));
    expect(found?.id).toBe(session.id);
    // The raw token is never stored.
    expect(await store.getSessionByTokenHash(token)).toBeNull();
  });

  it("expired sessions are rejected; signout deletes; reuse fails", async () => {
    const store = getStore();
    await store.init();
    const user = await store.createUser("expiry-user@test.dev", "hash", "member");
    const token = newSessionToken();
    await store.createSession(user.id, hashToken(token), Date.now() - 1000);
    // Expired = invalid (session layer decides; lookup still finds the row).
    const expired = await store.getSessionByTokenHash(hashToken(token));
    expect(expired?.expires_at).toBeLessThan(Date.now());

    const liveToken = newSessionToken();
    const live = await store.createSession(user.id, hashToken(liveToken), Date.now() + SESSION_TTL_MS);
    await store.deleteSession(live.id);
    expect(await store.getSessionByTokenHash(hashToken(liveToken))).toBeNull();
  });

  it("deleteExpiredSessions only removes that user's expired rows", async () => {
    const store = getStore();
    await store.init();
    const userA = await store.createUser("a@test.dev", "hash", "owner");
    const userB = await store.createUser("b@test.dev", "hash", "member");
    const expiredA = await store.createSession(userA.id, hashToken(newSessionToken()), Date.now() - 5000);
    const liveA = await store.createSession(userA.id, hashToken(newSessionToken()), Date.now() + 60_000);
    const expiredB = await store.createSession(userB.id, hashToken(newSessionToken()), Date.now() - 5000);
    await store.deleteExpiredSessions(userA.id, Date.now());
    expect(await store.getSessionByTokenHash(expiredA.token_hash)).toBeNull();
    expect(await store.getSessionByTokenHash(liveA.token_hash)).not.toBeNull();
    expect(await store.getSessionByTokenHash(expiredB.token_hash)).not.toBeNull();
  });
});

describe("POST /api/auth/register", () => {
  it("first user becomes owner, second becomes member", async () => {
    const first = await register("owner@example.com", "long-enough-pass");
    expect(first.status).toBe(201);
    const firstBody = (await first.json()) as { user: { role: string; email: string } };
    expect(firstBody.user.role).toBe("owner");
    expect(firstBody.user.email).toBe("owner@example.com");

    const second = await register("member@example.com", "long-enough-pass");
    expect(second.status).toBe(201);
    const secondBody = (await second.json()) as { user: { role: string } };
    expect(secondBody.user.role).toBe("member");
  });

  it("409 on duplicate email (case-insensitive)", async () => {
    expect((await register("dupe@example.com", "long-enough-pass")).status).toBe(201);
    const response = await register("DUPE@example.com", "another-long-pass");
    expect(response.status).toBe(409);
    const body = (await response.json()) as { error: string };
    expect(body.error).toMatch(/already registered/);
  });

  it("400 on invalid email or short password", async () => {
    expect((await register("not-an-email", "long-enough-pass")).status).toBe(400);
    expect((await register("no-tld@domain", "long-enough-pass")).status).toBe(400);
    expect((await register("ok@example.com", "short")).status).toBe(400);
    expect((await register("ok@example.com", "x".repeat(201))).status).toBe(400);
  });

  it("409 with a clear message when FLOWLOCK_REGISTRATION=closed", async () => {
    process.env["FLOWLOCK_REGISTRATION"] = "closed";
    const response = await register("late@example.com", "long-enough-pass");
    expect(response.status).toBe(409);
    const body = (await response.json()) as { error: string };
    expect(body.error).toMatch(/registration is closed/i);
  });

  it("sets the session cookie (register signs the user in)", async () => {
    const response = await register("cookie@example.com", "long-enough-pass");
    const cookie = cookieFrom(response);
    expect(cookie).toMatch(/^flowlock_session=[A-Za-z0-9_-]+/);
    expect(response.headers.get("set-cookie")).toContain("HttpOnly");
    expect(response.headers.get("set-cookie")).toContain("SameSite=Lax");
    expect(response.headers.get("set-cookie")).toContain("Path=/");
    const me = await meHandler(jsonRequest("GET", `${BASE}/api/auth/me`, undefined, cookie));
    expect(me.status).toBe(200);
  });
});

describe("POST /api/auth/signin + GET /api/auth/me", () => {
  it("signs in with the right password and reports email + role", async () => {
    await register("signin@example.com", "long-enough-pass");
    const response = await signin("signin@example.com", "long-enough-pass");
    expect(response.status).toBe(200);
    const body = (await response.json()) as { user: { email: string; role: string } };
    expect(body.user.email).toBe("signin@example.com");
    expect(body.user.role).toBe("owner");

    const me = await meHandler(jsonRequest("GET", `${BASE}/api/auth/me`, undefined, cookieFrom(response)));
    expect(me.status).toBe(200);
    const meBody = (await me.json()) as { email: string; role: string };
    expect(meBody).toEqual({ email: "signin@example.com", role: "owner" });
  });

  it("401 with the SAME message for unknown email and wrong password", async () => {
    await register("real@example.com", "long-enough-pass");
    const unknownEmail = await signin("ghost@example.com", "long-enough-pass");
    const wrongPassword = await signin("real@example.com", "definitely-not-the-pass");
    expect(unknownEmail.status).toBe(401);
    expect(wrongPassword.status).toBe(401);
    const unknownBody = (await unknownEmail.json()) as { error: string };
    const wrongBody = (await wrongPassword.json()) as { error: string };
    expect(unknownBody.error).toBe(wrongBody.error);
    expect(unknownBody.error).toMatch(/invalid email or password/);
  });

  it("401 on me without a session or with an expired one", async () => {
    const noSession = await meHandler(jsonRequest("GET", `${BASE}/api/auth/me`));
    expect(noSession.status).toBe(401);
    expect(((await noSession.json()) as { error: string }).error).toBe("sign in required");

    const store = getStore();
    await store.init();
    const user = await store.createUser("expired-me@test.dev", "hash", "member");
    const token = newSessionToken();
    await store.createSession(user.id, hashToken(token), Date.now() - 1000);
    const expiredMe = await meHandler(
      jsonRequest("GET", `${BASE}/api/auth/me`, undefined, `flowlock_session=${token}`)
    );
    expect(expiredMe.status).toBe(401);
  });

  it("rate-limits repeated failed sign-ins per IP (429), success resets", async () => {
    process.env["FLOWLOCK_SIGNIN_RATE_LIMIT"] = "2";
    try {
      await register("ratelimit@example.com", "long-enough-pass");
      expect((await signin("ratelimit@example.com", "wrong-pass-1")).status).toBe(401);
      expect((await signin("ratelimit@example.com", "wrong-pass-2")).status).toBe(401);
      const third = await signin("ratelimit@example.com", "wrong-pass-3");
      expect(third.status).toBe(429);
      expect(third.headers.get("retry-after")).toBeTruthy();
      // While the window is open even CORRECT credentials are throttled;
      // the counter only resets when the window expires (or via a success
      // before the lockout).
      const success = await signin("ratelimit@example.com", "long-enough-pass");
      expect(success.status).toBe(429);
      // ...but a different IP (x-forwarded-for) is unaffected.
      const otherIp = await signinHandler(
        new Request(`${BASE}/api/auth/signin`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.9" },
          body: JSON.stringify({ email: "ratelimit@example.com", password: "long-enough-pass" }),
        })
      );
      expect(otherIp.status).toBe(200);
    } finally {
      delete process.env["FLOWLOCK_SIGNIN_RATE_LIMIT"];
      resetRateLimits();
    }
  });

  it("successful sign-in deletes the user's expired sessions", async () => {
    const store = getStore();
    await store.init();
    await register("cleanup@example.com", "long-enough-pass");
    const user = await store.getUserByEmail("cleanup@example.com");
    expect(user).not.toBeNull();
    const staleToken = newSessionToken();
    await store.createSession(user!.id, hashToken(staleToken), Date.now() - 1000);
    const response = await signin("cleanup@example.com", "long-enough-pass");
    expect(response.status).toBe(200);
    expect(await store.getSessionByTokenHash(hashToken(staleToken))).toBeNull();
  });
});

describe("POST /api/auth/signout", () => {
  it("invalidates the session; the old cookie no longer authenticates", async () => {
    await register("signout@example.com", "long-enough-pass");
    const signinResponse = await signin("signout@example.com", "long-enough-pass");
    const cookie = cookieFrom(signinResponse);
    expect((await meHandler(jsonRequest("GET", `${BASE}/api/auth/me`, undefined, cookie))).status).toBe(200);

    const signout = await signoutHandler(jsonRequest("POST", `${BASE}/api/auth/signout`, undefined, cookie));
    expect(signout.status).toBe(200);
    expect(signout.headers.get("set-cookie")).toContain("Max-Age=0");

    const after = await meHandler(jsonRequest("GET", `${BASE}/api/auth/me`, undefined, cookie));
    expect(after.status).toBe(401);
  });

  it("is idempotent without a session", async () => {
    const response = await signoutHandler(jsonRequest("POST", `${BASE}/api/auth/signout`));
    expect(response.status).toBe(200);
    const body = (await response.json()) as { ok: boolean };
    expect(body.ok).toBe(true);
  });
});

describe("workflow isolation + auth walls", () => {
  it("users see only their own workflows (legacy unowned visible to all)", async () => {
    const firstCookie = cookieFrom(await register("alice@test.dev", "long-enough-pass"));
    const secondCookie = cookieFrom(await register("bob@test.dev", "long-enough-pass"));

    const aliceResponse = await createWorkflow(
      jsonRequest("POST", `${BASE}/api/workflows`, { name: "alice flow", definition: manualDefinition }, firstCookie)
    );
    const aliceWorkflow = ((await aliceResponse.json()) as { workflow: { id: string } }).workflow;

    const bobResponse = await createWorkflow(
      jsonRequest("POST", `${BASE}/api/workflows`, { name: "bob flow", definition: manualDefinition }, secondCookie)
    );
    const bobWorkflow = ((await bobResponse.json()) as { workflow: { id: string } }).workflow;

    const aliceList = (await (await listWorkflows(jsonRequest("GET", `${BASE}/api/workflows`, undefined, firstCookie))).json()) as {
      workflows: Array<{ id: string }>;
    };
    expect(aliceList.workflows.map((w) => w.id)).toContain(aliceWorkflow.id);
    expect(aliceList.workflows.map((w) => w.id)).not.toContain(bobWorkflow.id);

    const bobList = (await (await listWorkflows(jsonRequest("GET", `${BASE}/api/workflows`, undefined, secondCookie))).json()) as {
      workflows: Array<{ id: string }>;
    };
    expect(bobList.workflows.map((w) => w.id)).not.toContain(aliceWorkflow.id);

    // Legacy/unowned workflows (user_id NULL) are visible to any signed-in user.
    const store = getStore();
    await store.init();
    const legacy = await store.createWorkflow("legacy unowned", null);
    const aliceView = (await (await listWorkflows(jsonRequest("GET", `${BASE}/api/workflows`, undefined, firstCookie))).json()) as {
      workflows: Array<{ id: string; user_id: string | null }>;
    };
    const legacyEntry = aliceView.workflows.find((w) => w.id === legacy.id);
    expect(legacyEntry?.user_id).toBeNull();
  });

  it("401 on unauthenticated GET/POST of workflows and runs; webhook stays public", async () => {
    const cookie = cookieFrom(await register("walls@test.dev", "long-enough-pass"));
    const created = await createWorkflow(
      jsonRequest("POST", `${BASE}/api/workflows`, { name: "walled", definition: manualDefinition }, cookie)
    );
    const createdBody = (await created.json()) as { workflow: { id: string } };
    const id = createdBody.workflow.id;

    expect((await listWorkflows(jsonRequest("GET", `${BASE}/api/workflows`))).status).toBe(401);
    expect(
      (await createWorkflow(jsonRequest("POST", `${BASE}/api/workflows`, { name: "anon" }))).status
    ).toBe(401);

    const runResponse = await createRun(
      jsonRequest("POST", `${BASE}/api/workflows/${id}/runs`, { input: {} }),
      { params: Promise.resolve({ id }) }
    );
    expect(runResponse.status).toBe(401);
    expect(((await runResponse.json()) as { error: string }).error).toBe("sign in required");
    expect(
      (await listRunsHandler(new Request(`${BASE}/api/workflows/${id}/runs`), { params: Promise.resolve({ id }) })).status
    ).toBe(401);
    const runRead = await getRunHandler(new Request(`${BASE}/api/runs/whatever`), { params: Promise.resolve({ id: "whatever" }) });
    expect(runRead.status).toBe(401);
  });

  it("authenticated runs work; foreign runs read as 404", async () => {
    const aliceCookie = cookieFrom(await register("alice2@test.dev", "long-enough-pass"));
    const bobCookie = cookieFrom(await register("bob2@test.dev", "long-enough-pass"));
    const created = await createWorkflow(
      jsonRequest("POST", `${BASE}/api/workflows`, { name: "alice run", definition: manualDefinition }, aliceCookie)
    );
    const createdBody = (await created.json()) as { workflow: { id: string } };
    const id = createdBody.workflow.id;

    const runResponse = await createRun(
      jsonRequest("POST", `${BASE}/api/workflows/${id}/runs`, { input: { name: "x" } }, aliceCookie),
      { params: Promise.resolve({ id }) }
    );
    expect(runResponse.status).toBe(201);
    const runId = ((await runResponse.json()) as { run: { id: string } }).run.id;

    // Bob cannot even confirm the run exists.
    const bobRead = await getRunHandler(
      jsonRequest("GET", `${BASE}/api/runs/${runId}`, undefined, bobCookie),
      { params: Promise.resolve({ id: runId }) }
    );
    expect(bobRead.status).toBe(404);
  });
});
