import { describe, expect, it } from "vitest";
import { runDefinition, type EngineOptions } from "@/lib/engine";
import type { Definition, Node } from "@/lib/schema";
import { SsrfError, StepTimeoutError } from "@/lib/errors";
import { assertPublicUrl } from "@/lib/ssrf";

function def(nodes: Node[]): Definition {
  return { nodes };
}

const publicResolver = async (hostname: string): Promise<string[]> => {
  if (hostname === "blocked.example") return ["10.0.0.5"];
  if (hostname === "mixed.example") return ["93.184.216.34", "192.168.1.1"];
  if (hostname === "ipv6bad.example") return ["fd00::5"];
  if (hostname === "undetectable.example") return ["not-an-ip"];
  return ["93.184.216.34"];
};

function jsonResponseFixture(body: string, status = 200, headers: Record<string, string> = { "content-type": "application/json" }): Response {
  return new Response(body, { status, headers });
}

const baseOpts: EngineOptions = {
  maxSteps: 10,
  stepTimeoutMs: 5_000,
  resolveDns: publicResolver,
};

describe("runDefinition: http.request node", () => {
  it("performs a GET and exposes status, headers, body and parsed JSON", async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), init });
      return jsonResponseFixture('{"value": 42}');
    };
    const result = await runDefinition(
      def([
        { type: "trigger", trigger: "manual" },
        {
          type: "http.request",
          url: "https://api.example.com/data",
          headers: { Accept: "application/json" },
          id: "fetch",
        },
      ]),
      {},
      { ...baseOpts, fetchImpl }
    );
    expect(result.status).toBe("success");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://api.example.com/data");
    expect(calls[0]?.init?.redirect).toBe("error");
    expect(calls[0]?.init?.method).toBe("GET");
    const output = result.output as { status: number; ok: boolean; body: string; body_json?: unknown; headers: Record<string, string> };
    expect(output.status).toBe(200);
    expect(output.ok).toBe(true);
    expect(output.body).toBe('{"value": 42}');
    expect(output.body_json).toEqual({ value: 42 });
    expect(output.headers["content-type"]).toBe("application/json");
    // The transform step can reach into the JSON body by node id alias.
    const chained = await runDefinition(
      def([
        { type: "trigger", trigger: "manual" },
        { type: "http.request", url: "https://api.example.com/data", id: "fetch" },
        { type: "transform", template: "got {{outputs.fetch.body_json.value}}" },
      ]),
      {},
      { ...baseOpts, fetchImpl }
    );
    expect(chained.output).toBe("got 42");
  });

  it("sends method, headers and body", async () => {
    const calls: Array<{ init: RequestInit | undefined }> = [];
    const fetchImpl: typeof fetch = async (_input, init) => {
      calls.push({ init });
      return jsonResponseFixture("{}", 201);
    };
    const result = await runDefinition(
      def([
        { type: "trigger", trigger: "manual" },
        {
          type: "http.request",
          url: "https://api.example.com/create",
          method: "POST",
          headers: { "content-type": "application/json" },
          body: '{"a":1}',
        },
      ]),
      {},
      { ...baseOpts, fetchImpl }
    );
    expect(result.status).toBe("success");
    const init = calls[0]?.init;
    expect(init?.method).toBe("POST");
    expect(init?.body).toBe('{"a":1}');
    const headers = init?.headers as Record<string, string> | undefined;
    expect(headers?.["content-type"]).toBe("application/json");
  });

  it("does not fail the run on non-2xx responses (branch via condition instead)", async () => {
    const fetchImpl: typeof fetch = async () => jsonResponseFixture('{"error":"boom"}', 500);
    const result = await runDefinition(
      def([
        { type: "trigger", trigger: "manual" },
        { type: "http.request", url: "https://api.example.com/x" },
      ]),
      {},
      { ...baseOpts, fetchImpl }
    );
    expect(result.status).toBe("success");
    const output = result.output as { status: number; ok: boolean };
    expect(output.status).toBe(500);
    expect(output.ok).toBe(false);
  });

  it("blocks SSRF targets before any request is made", async () => {
    let fetchCalled = false;
    const fetchImpl: typeof fetch = async () => {
      fetchCalled = true;
      return jsonResponseFixture("{}");
    };
    const result = await runDefinition(
      def([
        { type: "trigger", trigger: "manual" },
        { type: "http.request", url: "http://127.0.0.1:8080/admin" },
      ]),
      {},
      { ...baseOpts, fetchImpl }
    );
    expect(result.status).toBe("failed");
    expect(result.error).toMatch(/blocked target address|127\.0\.0\.0\/8/);
    expect(fetchCalled).toBe(false);
    expect(result.steps[1]?.ok).toBe(false);
  });

  it("blocks hostnames that resolve to any private address", async () => {
    const fetchImpl: typeof fetch = async () => jsonResponseFixture("{}");
    const result = await runDefinition(
      def([
        { type: "trigger", trigger: "manual" },
        { type: "http.request", url: "https://mixed.example/x" },
      ]),
      {},
      { ...baseOpts, fetchImpl }
    );
    expect(result.status).toBe("failed");
    expect(result.error).toMatch(/192\.168\.1\.1/);
    expect(fetchImpl).toBeDefined();
  });

  it("blocks non-http schemes", async () => {
    const result = await runDefinition(
      def([
        { type: "trigger", trigger: "manual" },
        { type: "http.request", url: "ftp://example.com/file" },
      ]),
      {},
      baseOpts
    );
    expect(result.status).toBe("failed");
    expect(result.error).toMatch(/blocked scheme ftp/);
  });

  it("enforces the per-step timeout with an AbortController", async () => {
    const fetchImpl: typeof fetch = (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal as AbortSignal | undefined;
        if (signal === undefined) {
          reject(new Error("no abort signal passed to fetch"));
          return;
        }
        signal.addEventListener("abort", () => {
          reject(signal.reason ?? new Error("aborted"));
        });
      });
    const result = await runDefinition(
      def([
        { type: "trigger", trigger: "manual" },
        { type: "http.request", url: "https://slow.example.com/hang" },
      ]),
      {},
      { ...baseOpts, stepTimeoutMs: 50, fetchImpl }
    );
    expect(result.status).toBe("failed");
    expect(result.error).toBe(new StepTimeoutError("http.request", 50).message);
    expect(result.error).toMatch(/exceeded its 50ms timeout/);
  });

  it("honors a shorter node-level timeout_ms", async () => {
    const fetchImpl: typeof fetch = (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal as AbortSignal;
        signal.addEventListener("abort", () => reject(new Error("aborted")));
      });
    const result = await runDefinition(
      def([
        { type: "trigger", trigger: "manual" },
        { type: "http.request", url: "https://slow.example.com/hang", timeout_ms: 30 },
      ]),
      {},
      { ...baseOpts, stepTimeoutMs: 5_000, fetchImpl }
    );
    expect(result.status).toBe("failed");
    expect(result.error).toMatch(/exceeded its 30ms timeout/);
  });

  it("caps node timeout_ms at the engine step timeout", async () => {
    const fetchImpl: typeof fetch = (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal as AbortSignal;
        signal.addEventListener("abort", () => reject(new Error("aborted")));
      });
    const result = await runDefinition(
      def([
        { type: "trigger", trigger: "manual" },
        // Node asks for 60s; the engine step timeout of 60ms must win.
        { type: "http.request", url: "https://slow.example.com/hang", timeout_ms: 60_000 },
      ]),
      {},
      { ...baseOpts, stepTimeoutMs: 60, fetchImpl }
    );
    expect(result.status).toBe("failed");
    expect(result.error).toMatch(/exceeded its 60ms timeout/);
  });

  it("rejects oversized responses (~1MB cap) even without content-length", async () => {
    const big = "y".repeat(1_100_000);
    const fetchImpl: typeof fetch = async () =>
      new Response(big, { status: 200, headers: { "content-type": "text/plain" } });
    const result = await runDefinition(
      def([
        { type: "trigger", trigger: "manual" },
        { type: "http.request", url: "https://big.example.com/blob" },
      ]),
      {},
      { ...baseOpts, fetchImpl }
    );
    expect(result.status).toBe("failed");
    expect(result.error).toMatch(/exceeded the 1048576 byte limit/);
  });

  it("rejects a declared content-length over the cap before reading", async () => {
    const fetchImpl: typeof fetch = async () =>
      new Response("should not be read", {
        status: 200,
        headers: { "content-type": "text/plain", "content-length": String(2_000_000) },
      });
    const result = await runDefinition(
      def([
        { type: "trigger", trigger: "manual" },
        { type: "http.request", url: "https://big.example.com/blob" },
      ]),
      {},
      { ...baseOpts, fetchImpl }
    );
    expect(result.status).toBe("failed");
    expect(result.error).toMatch(/exceeded the 1048576 byte limit/);
  });

  it("accepts responses just under the cap", async () => {
    const body = "z".repeat(1_000_000);
    const fetchImpl: typeof fetch = async () =>
      new Response(body, { status: 200, headers: { "content-type": "text/plain" } });
    const result = await runDefinition(
      def([
        { type: "trigger", trigger: "manual" },
        { type: "http.request", url: "https://big.example.com/blob" },
      ]),
      {},
      { ...baseOpts, fetchImpl }
    );
    expect(result.status).toBe("success");
    expect((result.output as { body: string }).body).toHaveLength(1_000_000);
  });

  it("blocks metadata endpoint via direct URL", async () => {
    const fetchImpl: typeof fetch = async () => jsonResponseFixture("{}");
    const result = await runDefinition(
      def([
        { type: "trigger", trigger: "manual" },
        { type: "http.request", url: "http://169.254.169.254/latest/meta-data/" },
      ]),
      {},
      { ...baseOpts, fetchImpl }
    );
    expect(result.status).toBe("failed");
    expect(result.error).toMatch(/169\.254\.0\.0\/16|link-local/);
    expect(fetchImpl).toBeDefined();
  });

  it("rejects redirects: engine must pass redirect=error and real fetch throws", async () => {
    // Emulate platform behavior: redirect:"error" makes fetch throw on a 302.
    const fetchImpl: typeof fetch = async (_input, init) => {
      if ((init?.redirect ?? "follow") !== "error") {
        throw new TypeError("engine must set redirect: error");
      }
      return jsonResponseFixture("{}");
    };
    const result = await runDefinition(
      def([
        { type: "trigger", trigger: "manual" },
        { type: "http.request", url: "https://redirect.example.com/a" },
      ]),
      {},
      { ...baseOpts, fetchImpl }
    );
    expect(result.status).toBe("success");
  });

  it("fails closed when DNS resolution fails", async () => {
    let fetchCalled = false;
    const fetchImpl: typeof fetch = async () => {
      fetchCalled = true;
      return jsonResponseFixture("{}");
    };
    const result = await runDefinition(
      def([
        { type: "trigger", trigger: "manual" },
        { type: "http.request", url: "https://undetectable.example/x" },
      ]),
      {},
      { ...baseOpts, fetchImpl }
    );
    expect(result.status).toBe("failed");
    expect(result.error).toMatch(/unparseable address.*fail-closed/);
    expect(fetchCalled).toBe(false);
  });
});

describe("assertPublicUrl DNS fail-closed", () => {
  it("rejects when the resolver throws", async () => {
    const resolver = async (): Promise<string[]> => {
      throw new Error("SERVFAIL");
    };
    await expect(assertPublicUrl("https://down.example/x", resolver)).rejects.toThrowError(SsrfError);
    await expect(assertPublicUrl("https://down.example/x", resolver)).rejects.toThrowError(/DNS resolution failed.*fail-closed.*SERVFAIL/);
  });

  it("rejects when the resolver returns nothing", async () => {
    const resolver = async (): Promise<string[]> => [];
    await expect(assertPublicUrl("https://empty.example/x", resolver)).rejects.toThrowError(/no addresses.*fail-closed/);
  });

  it("passes for public resolutions and returns the parsed URL", async () => {
    const url = await assertPublicUrl("https://ok.example/x", publicResolver);
    expect(url.hostname).toBe("ok.example");
  });
});
