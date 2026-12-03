import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HTTPClient } from "../../src/client.js";
import { commandRequestTimeoutMs } from "../../src/commands.js";
import { SandboxError, SandboxNotFoundError, StreamError } from "../../src/errors.js";
import { Sandbox } from "../../src/sandbox.js";

/** One scripted answer of the mock server. */
interface Reply {
  status?: number;
  body?: unknown;
  headers?: Record<string, string>;
  /** Close the connection without answering (a network error for the client). */
  drop?: boolean;
  /** Delay before answering, in milliseconds. */
  delayMs?: number;
}

interface Recorded {
  method: string;
  path: string;
  body: any;
  at: number;
}

/** Mock OmniRun API: answers each request with the next scripted reply (the last one repeats). */
class MockApi {
  readonly requests: Recorded[] = [];
  private replies: Reply[] = [];
  private server: Server;
  url = "";

  constructor() {
    this.server = createServer((req, res) => this.handle(req, res));
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  script(...replies: Reply[]): void {
    this.replies = replies;
  }

  count(method: string, path: string): number {
    return this.requests.filter((r) => r.method === method && r.path === path).length;
  }

  private handle(req: IncomingMessage, res: ServerResponse): void {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString();
      let body: any = raw;
      try {
        body = raw ? JSON.parse(raw) : undefined;
      } catch {
        // keep raw
      }
      this.requests.push({ method: req.method ?? "", path: req.url ?? "", body, at: Date.now() });
      const reply = (this.replies.length > 1 ? this.replies.shift() : this.replies[0]) ?? { status: 200, body: {} };
      const send = () => {
        if (reply.drop) {
          req.socket.destroy();
          return;
        }
        const status = reply.status ?? 200;
        if (status === 204) {
          res.writeHead(204, reply.headers);
          res.end();
          return;
        }
        res.writeHead(status, { "content-type": "application/json", ...reply.headers });
        res.end(JSON.stringify(reply.body ?? {}));
      };
      if (reply.delayMs) setTimeout(send, reply.delayMs);
      else send();
    });
  }
}

const err = (code: number, reason?: string, extra?: Record<string, unknown>) => ({
  code,
  message: `refused (${reason ?? "no reason"})`,
  ...(reason ? { reason } : {}),
  ...extra,
});

const CREATED = { status: 201, body: { sandboxID: "sbx1", templateID: "python-3.15", region: "fsn1" } };
const CMD_OK = { status: 200, body: { stdout: "hi\n", stderr: "", exit_code: 0, exitCode: 0 } };

describe("retry rules (mock HTTP server)", () => {
  let api: MockApi;
  let base: { apiUrl: string; apiKey: string };

  beforeEach(async () => {
    api = new MockApi();
    await api.start();
    base = { apiUrl: api.url, apiKey: "test-key" };
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await api.stop();
  });

  const client = (retry?: any) =>
    new HTTPClient({ ...base, requestTimeout: 10_000, retry });

  describe("idempotent calls (GET, DELETE)", () => {
    for (const status of [429, 502, 503, 504]) {
      it(`retries GET on ${status}`, async () => {
        api.script({ status, body: err(status) }, { status: 200, body: { ok: true } });
        await expect(client().get("/sandboxes/sbx1")).resolves.toEqual({ ok: true });
        expect(api.requests).toHaveLength(2);
      });
    }

    it("retries DELETE on 504 node_timeout", async () => {
      api.script(
        { status: 504, body: err(504, "node_timeout"), headers: { "Retry-After": "0" } },
        { status: 204 },
      );
      await expect(client().delete("/sandboxes/sbx1")).resolves.toBeUndefined();
      expect(api.count("DELETE", "/sandboxes/sbx1")).toBe(2);
    });

    it("retries GET on a network error", async () => {
      api.script({ drop: true }, { status: 200, body: { ok: true } });
      await expect(client().get("/sandboxes/sbx1")).resolves.toEqual({ ok: true });
      expect(api.requests).toHaveLength(2);
    });

    it("does not retry GET on 400, 404 or 500", async () => {
      for (const status of [400, 404, 500]) {
        api.requests.length = 0;
        api.script({ status, body: err(status) });
        await expect(client().get("/sandboxes/sbx1")).rejects.toMatchObject({ status, retryable: false });
        expect(api.requests).toHaveLength(1);
      }
    });

    it("honours Retry-After before the next attempt", async () => {
      api.script(
        { status: 503, body: err(503, "node_unavailable"), headers: { "Retry-After": "1" } },
        { status: 200, body: { ok: true } },
      );
      await client().get("/sandboxes/sbx1");
      expect(api.requests).toHaveLength(2);
      expect(api.requests[1].at - api.requests[0].at).toBeGreaterThanOrEqual(950);
    });

    it("stops after maxAttempts (default 3)", async () => {
      api.script({ status: 503, body: err(503, "node_unavailable"), headers: { "Retry-After": "0" } });
      await expect(client().get("/sandboxes/sbx1")).rejects.toMatchObject({ status: 503, retryable: true });
      expect(api.requests).toHaveLength(3);
    });

    it("respects a configured maxAttempts", async () => {
      api.script({ status: 503, body: err(503), headers: { "Retry-After": "0" } });
      await expect(client({ maxAttempts: 5 }).get("/x")).rejects.toMatchObject({ status: 503 });
      expect(api.requests).toHaveLength(5);
    });

    it("does not wait longer than maxTotalWaitMs in total", async () => {
      api.script({ status: 503, body: err(503, "no_healthy_node"), headers: { "Retry-After": "30" } });
      const started = Date.now();
      await expect(client({ maxTotalWaitMs: 1000 }).get("/x")).rejects.toMatchObject({
        status: 503,
        retryAfterSeconds: 30,
      });
      expect(api.requests).toHaveLength(1);
      expect(Date.now() - started).toBeLessThan(1000);
    });

    it("can be switched off with retry: false", async () => {
      api.script({ status: 503, body: err(503, "node_unavailable"), headers: { "Retry-After": "0" } });
      await expect(client(false).get("/x")).rejects.toMatchObject({ status: 503, retryable: true });
      expect(api.requests).toHaveLength(1);
    });

    it("can be switched off with maxAttempts: 1", async () => {
      api.script({ drop: true });
      await expect(client({ maxAttempts: 1 }).get("/x")).rejects.toBeInstanceOf(TypeError);
      expect(api.requests).toHaveLength(1);
    });
  });

  describe("create (POST /sandboxes)", () => {
    it("is re-sent after 503 node_unavailable, honouring Retry-After", async () => {
      api.script(
        { status: 503, body: err(503, "node_unavailable"), headers: { "Retry-After": "1" } },
        CREATED,
      );
      const sbx = await Sandbox.create("python-3.15", base);
      expect(sbx.sandboxId).toBe("sbx1");
      expect(api.count("POST", "/sandboxes")).toBe(2);
      expect(api.requests[1].at - api.requests[0].at).toBeGreaterThanOrEqual(950);
    });

    it("is re-sent after 503 no_healthy_node and 429 no_capacity", async () => {
      api.script(
        { status: 503, body: err(503, "no_healthy_node"), headers: { "Retry-After": "0" } },
        { status: 429, body: err(429, "no_capacity"), headers: { "Retry-After": "0" } },
        CREATED,
      );
      await Sandbox.create("python-3.15", base);
      expect(api.count("POST", "/sandboxes")).toBe(3);
    });

    it("is NOT re-sent after 504 node_timeout", async () => {
      api.script(
        { status: 504, body: err(504, "node_timeout"), headers: { "Retry-After": "10" } },
        CREATED,
      );
      await expect(Sandbox.create("python-3.15", base)).rejects.toMatchObject({
        status: 504,
        reason: "node_timeout",
        retryAfterSeconds: 10,
        retryable: false,
      });
      expect(api.count("POST", "/sandboxes")).toBe(1);
    });

    it("is NOT re-sent after a network error", async () => {
      api.script({ drop: true }, CREATED);
      await expect(Sandbox.create("python-3.15", base)).rejects.toBeInstanceOf(TypeError);
      expect(api.count("POST", "/sandboxes")).toBe(1);
    });

    it("is NOT re-sent after 502, 500 or a 503 without a known reason", async () => {
      for (const reply of [
        { status: 502, body: err(502) },
        { status: 500, body: err(500) },
        { status: 503, body: err(503) },
      ]) {
        api.requests.length = 0;
        api.script(reply, CREATED);
        await expect(Sandbox.create("python-3.15", base)).rejects.toMatchObject({
          status: reply.status,
          retryable: false,
        });
        expect(api.count("POST", "/sandboxes")).toBe(1);
      }
    });

    it("is not re-sent on the account's own sandbox limit, but reports it as retryable", async () => {
      api.script(
        { status: 429, body: err(429, "per_user_sandbox_limit"), headers: { "Retry-After": "10" } },
        CREATED,
      );
      await expect(Sandbox.create("python-3.15", base)).rejects.toMatchObject({
        status: 429,
        reason: "per_user_sandbox_limit",
        retryAfterSeconds: 10,
        retryable: true,
      });
      expect(api.count("POST", "/sandboxes")).toBe(1);
    });

    it("is not re-sent when retries are switched off", async () => {
      api.script({ status: 503, body: err(503, "node_unavailable"), headers: { "Retry-After": "0" } }, CREATED);
      await expect(Sandbox.create("python-3.15", { ...base, retry: false })).rejects.toMatchObject({
        status: 503,
      });
      expect(api.count("POST", "/sandboxes")).toBe(1);
    });
  });

  describe("command and code execution", () => {
    const connect = async () => {
      api.script({ status: 200, body: { sandboxID: "sbx1", region: "hel1" } });
      const sbx = await Sandbox.connect("sbx1", base);
      api.requests.length = 0;
      return sbx;
    };

    for (const reply of [
      { status: 502, body: err(502, "node_connection_lost") },
      { status: 503, body: err(503, "node_unavailable"), headers: { "Retry-After": "0" } },
      { status: 504, body: err(504, "node_timeout"), headers: { "Retry-After": "0" } },
      { status: 429, body: err(429, "rate_limited"), headers: { "Retry-After": "0" } },
    ]) {
      it(`a command POST is never re-sent after ${reply.status}`, async () => {
        const sbx = await connect();
        api.script(reply, CMD_OK);
        await expect(sbx.commands.run("touch /tmp/once")).rejects.toMatchObject({
          status: reply.status,
          retryable: false,
        });
        expect(api.count("POST", "/sandboxes/sbx1/commands")).toBe(1);
      });
    }

    it("a command POST is never re-sent after a network error", async () => {
      const sbx = await connect();
      api.script({ drop: true }, CMD_OK);
      await expect(sbx.commands.run("touch /tmp/once")).rejects.toBeInstanceOf(TypeError);
      expect(api.count("POST", "/sandboxes/sbx1/commands")).toBe(1);
    });

    it("a background command POST is never re-sent", async () => {
      const sbx = await connect();
      api.script({ status: 503, body: err(503, "node_unavailable"), headers: { "Retry-After": "0" } });
      await expect(sbx.commands.run("sleep 1", { background: true })).rejects.toMatchObject({ status: 503 });
      expect(api.count("POST", "/sandboxes/sbx1/commands")).toBe(1);
    });

    it("code execution POSTs are never re-sent", async () => {
      const sbx = await connect();
      api.script({ status: 502, body: err(502, "node_connection_lost") });
      await expect(sbx.runCode("print(1)")).rejects.toMatchObject({
        status: 502,
        reason: "node_connection_lost",
        retryAfterSeconds: undefined,
        retryable: false,
      });
      await expect(sbx.contexts.execute("ctx1", "x = 1")).rejects.toMatchObject({ status: 502 });
      expect(api.count("POST", "/sandboxes/sbx1/code")).toBe(1);
      expect(api.count("POST", "/sandboxes/sbx1/contexts/ctx1/execute")).toBe(1);
    });
  });

  describe("command results and timeout", () => {
    const connect = async () => {
      api.script({ status: 200, body: { sandboxID: "sbx1" } });
      const sbx = await Sandbox.connect("sbx1", { ...base, requestTimeout: 300 });
      api.requests.length = 0;
      return sbx;
    };

    it("reads the exit code from exit_code or exitCode", async () => {
      const sbx = await connect();
      api.script({ status: 200, body: { stdout: "a", stderr: "", exitCode: 0 } });
      expect((await sbx.commands.run("true")).exitCode).toBe(0);
      api.script({ status: 200, body: { stdout: "a", stderr: "", exit_code: 0 } });
      expect((await sbx.commands.run("true")).exitCode).toBe(0);
      api.script({ status: 200, body: { stdout: "", stderr: "boom", exitCode: 3 } });
      await expect(sbx.commands.run("false")).rejects.toMatchObject({ exitCode: 3 });
      api.script({ status: 200, body: { stdout: "", stderr: "", exit_code: 7, exitCode: 7 } });
      expect((await sbx.runCode("exit(7)")).exitCode).toBe(7);
    });

    it("the request timeout follows the command timeout plus a margin", () => {
      expect(commandRequestTimeoutMs()).toBe(75_000);
      expect(commandRequestTimeoutMs(600)).toBe(615_000);
      expect(commandRequestTimeoutMs(3600)).toBe(3_615_000);
      expect(commandRequestTimeoutMs(99_999)).toBe(3_615_000);
    });

    it("a blocking command outlives the general requestTimeout", async () => {
      const sbx = await connect(); // requestTimeout: 300 ms
      const spy = vi.spyOn(AbortSignal, "timeout");
      api.script({ ...CMD_OK, delayMs: 700 });
      const result = await sbx.commands.run("sleep 600", { timeout: 600 });
      expect(result.exitCode).toBe(0);
      expect(spy).toHaveBeenLastCalledWith(615_000);
      expect(api.requests[0].body.timeout).toBe(600);
    });

    it("a per-call requestTimeout overrides it", async () => {
      const sbx = await connect();
      const spy = vi.spyOn(AbortSignal, "timeout");
      api.script(CMD_OK);
      await sbx.commands.run("true", { timeout: 600, requestTimeout: 5_000 });
      expect(spy).toHaveBeenLastCalledWith(5_000);
    });
  });

  describe("regions", () => {
    it("sends region on create (template + options) and exposes sandbox.region", async () => {
      api.script(CREATED);
      const sbx = await Sandbox.create("python-3.15", { ...base, region: "fsn1" });
      expect(api.requests[0].body).toMatchObject({ template: "python-3.15", region: "fsn1" });
      expect(sbx.region).toBe("fsn1");
    });

    it("sends region on create (single options object)", async () => {
      api.script(CREATED);
      const sbx = await Sandbox.create({ ...base, template: "node-26", region: "fsn1" });
      expect(api.requests[0].body).toMatchObject({ template: "node-26", region: "fsn1" });
      expect(sbx.region).toBe("fsn1");
    });

    it("leaves region out when not given and keeps the old call forms working", async () => {
      api.script({ status: 201, body: { sandboxID: "sbx2" } });
      vi.stubEnv("OMNIRUN_API_URL", api.url);
      vi.stubEnv("OMNIRUN_API_KEY", "test-key");
      const a = await Sandbox.create("python-3.15");
      const b = await Sandbox.create();
      vi.unstubAllEnvs();
      expect(api.requests[0].body).toEqual({ template: "python-3.15", timeout: 300 });
      expect(api.requests[1].body).toEqual({ template: "python-3.11", timeout: 300 });
      expect(a.region).toBeUndefined();
      expect(b.sandboxId).toBe("sbx2");
    });

    it("exposes region on connect, getInfo and list", async () => {
      const info = { sandboxID: "sbx1", templateID: "python-3.15", state: "running", region: "hel1" };
      api.script({ status: 200, body: info });
      const sbx = await Sandbox.connect("sbx1", base);
      expect(sbx.region).toBe("hel1");
      expect((await sbx.getInfo()).region).toBe("hel1");
      api.script({ status: 200, body: [info, { ...info, sandboxID: "sbx2", region: "fsn1" }] });
      const list = await Sandbox.list(base);
      expect(list.map((s) => s.region)).toEqual(["hel1", "fsn1"]);
    });

    it("lists regions", async () => {
      api.script({
        status: 200,
        body: [
          { id: "fsn1", default: false, healthy: true },
          { id: "hel1", default: true, healthy: false },
        ],
      });
      await expect(Sandbox.regions(base)).resolves.toEqual([
        { id: "fsn1", default: false, healthy: true },
        { id: "hel1", default: true, healthy: false },
      ]);
      expect(api.requests[0]).toMatchObject({ method: "GET", path: "/regions" });
    });

    it("surfaces unknown_region without retrying", async () => {
      api.script({ status: 400, body: err(400, "unknown_region") });
      await expect(Sandbox.create("python-3.15", { ...base, region: "nope" })).rejects.toMatchObject({
        status: 400,
        reason: "unknown_region",
        retryable: false,
      });
      expect(api.requests).toHaveLength(1);
    });
  });

  describe("error fields", () => {
    it("exposes status, reason, detail, retryAfterSeconds and retryable", async () => {
      api.script({
        status: 429,
        body: err(429, "no_capacity", { detail: "sandbox_ram_budget_exceeded" }),
        headers: { "Retry-After": "10" },
      });
      const e = await Sandbox.create("python-3.15", { ...base, retry: false }).catch((x) => x);
      expect(e).toBeInstanceOf(SandboxError);
      expect(e).toBeInstanceOf(Error);
      expect(e.name).toBe("SandboxError");
      expect(e.message).toBe("API error 429: refused (no_capacity)");
      expect(e.status).toBe(429);
      expect(e.reason).toBe("no_capacity");
      expect(e.detail).toBe("sandbox_ram_budget_exceeded");
      expect(e.retryAfterSeconds).toBe(10);
      expect(e.retryable).toBe(true);
    });

    it("leaves the fields undefined when the service sends none", async () => {
      for (const [status, reason] of [[403, "approval_required"], [402, undefined]] as const) {
        api.script({ status, body: err(status, reason) });
        const e = await Sandbox.create("python-3.15", base).catch((x) => x);
        expect(e).toBeInstanceOf(SandboxError);
        expect(e).toMatchObject({ status, reason, retryable: false });
        expect(e.detail).toBeUndefined();
        expect(e.retryAfterSeconds).toBeUndefined();
      }
    });

    it("parses an HTTP-date Retry-After and ignores garbage", async () => {
      api.script({
        status: 503,
        body: err(503, "node_unavailable"),
        headers: { "Retry-After": new Date(Date.now() + 20_000).toUTCString() },
      });
      const e = await client(false).get("/x").catch((x) => x);
      expect(e.retryAfterSeconds).toBeGreaterThan(15);
      expect(e.retryAfterSeconds).toBeLessThanOrEqual(21);
      api.script({ status: 503, body: err(503), headers: { "Retry-After": "soon" } });
      const e2 = await client(false).get("/x").catch((x) => x);
      expect(e2.retryAfterSeconds).toBeUndefined();
    });

    it("keeps SandboxNotFoundError and StreamError as SandboxError subclasses", async () => {
      api.script({ status: 404, body: err(404) });
      const notFound = await Sandbox.connect("gone", base).catch((x) => x);
      expect(notFound).toBeInstanceOf(SandboxNotFoundError);
      expect(notFound).toBeInstanceOf(SandboxError);
      expect(notFound).toMatchObject({ status: 404, retryable: false });

      api.script({ status: 503, body: err(503, "node_unavailable"), headers: { "Retry-After": "5" } });
      const stream = client().streamSSE("/sandboxes/sbx1/commands/1/stream");
      const streamErr = await stream.next().catch((x) => x);
      expect(streamErr).toBeInstanceOf(StreamError);
      expect(streamErr).toBeInstanceOf(SandboxError);
      expect(streamErr).toMatchObject({ status: 503, reason: "node_unavailable", retryAfterSeconds: 5 });
    });
  });

  describe("other POSTs", () => {
    it("idempotent POSTs (setTimeout, file write) are retried on 504", async () => {
      api.script({ status: 200, body: { sandboxID: "sbx1" } });
      const sbx = await Sandbox.connect("sbx1", base);
      api.requests.length = 0;
      api.script(
        { status: 504, body: err(504, "node_timeout"), headers: { "Retry-After": "0" } },
        { status: 200, body: { timeout: 900 } },
      );
      await expect(sbx.setTimeout(3600)).resolves.toBe(900);
      expect(api.count("POST", "/sandboxes/sbx1/timeout")).toBe(2);
    });

    it("other POSTs are retried only on a refusal (429, 503 node_unavailable)", async () => {
      api.script({ status: 503, body: err(503, "node_unavailable"), headers: { "Retry-After": "0" } }, { status: 200, body: {} });
      await client().post("/sandboxes/sbx1/pause");
      expect(api.requests).toHaveLength(2);

      api.requests.length = 0;
      api.script({ status: 504, body: err(504, "node_timeout"), headers: { "Retry-After": "0" } }, { status: 200, body: {} });
      await expect(client().post("/sandboxes/sbx1/pause")).rejects.toMatchObject({ status: 504, retryable: false });
      expect(api.requests).toHaveLength(1);
    });
  });
});
