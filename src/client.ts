import type { ConnectionConfig } from "./config.js";
import { DEFAULT_RETRY_MAX_ATTEMPTS, DEFAULT_RETRY_MAX_TOTAL_WAIT_MS } from "./config.js";
import { encryptE2EEJSON, decryptE2EEJSON } from "./e2ee.js";
import { SandboxError, StreamError, type SandboxErrorInfo } from "./errors.js";
import type { StreamEvent } from "./models.js";

/**
 * When a failed request may be sent again automatically.
 *
 * - `"idempotent"`: sending it twice is harmless (GET, DELETE, idempotent
 *   POSTs). Retried on network errors and on 429/502/503/504.
 * - `"refusal"`: not idempotent (e.g. `POST /sandboxes`). Retried only when the
 *   service refused the request without acting on it: 429, and 503 with reason
 *   `node_unavailable` or `no_healthy_node`. Never on 502/504 or a network
 *   error, after which the request may have taken effect.
 * - `"never"`: never retried (command and code execution).
 */
export type RetryPolicy = "idempotent" | "refusal" | "never";

/** Per-request options for {@link HTTPClient} calls. */
export interface RequestOptions {
  /** Retry policy for this request. */
  retry?: RetryPolicy;
  /** Request timeout in milliseconds for this request, instead of the configured `requestTimeout`. */
  timeoutMs?: number;
}

/** 429 reasons that waiting does not resolve: the account's own sandboxes use its limit. */
const ACCOUNT_LIMIT_REASONS = new Set(["per_user_sandbox_limit", "per_user_ram_limit"]);
/** 503 reasons on which the service guarantees the request was not carried out. */
const REFUSED_503_REASONS = new Set(["node_unavailable", "no_healthy_node"]);
/** Backoff before the first retry when the service sent no `Retry-After`; doubles per attempt. */
const BASE_BACKOFF_MS = 250;

/** Whether sending the same request again is safe under `policy`. */
function isRetryable(policy: RetryPolicy, status: number, reason?: string): boolean {
  if (policy === "never") return false;
  if (status === 429) return true;
  if (policy === "idempotent") return status === 502 || status === 503 || status === 504;
  return status === 503 && reason !== undefined && REFUSED_503_REASONS.has(reason);
}

/** Parse a `Retry-After` header (delta seconds or HTTP date) into seconds. */
export function parseRetryAfter(value: string | null): number | undefined {
  if (value == null) return undefined;
  const trimmed = value.trim();
  if (trimmed === "") return undefined;
  if (/^\d+(\.\d+)?$/.test(trimmed)) return Number(trimmed);
  const date = Date.parse(trimmed);
  if (Number.isNaN(date)) return undefined;
  return Math.max(0, Math.ceil((date - Date.now()) / 1000));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Low-level HTTP transport for OmniRun API requests. */
export class HTTPClient {
  private config: ConnectionConfig;
  private e2eeKey: CryptoKey | null = null;

  constructor(config: ConnectionConfig) {
    this.config = config;
    if (
      config.apiUrl.startsWith("http://") &&
      !config.apiUrl.includes("localhost") &&
      !config.apiUrl.includes("127.0.0.1")
    ) {
      console.warn(
        "[omnirun] WARNING: API URL uses unencrypted HTTP. API keys will be sent in plaintext. Use HTTPS for production.",
      );
    }
  }

  setE2EEKey(key: CryptoKey): void {
    this.e2eeKey = key;
  }

  get baseUrl(): string {
    return this.config.apiUrl;
  }

  private get authHeaders(): Record<string, string> {
    const h: Record<string, string> = {};
    if (this.config.apiKey) {
      h["X-API-Key"] = this.config.apiKey;
    }
    return h;
  }

  private get jsonHeaders(): Record<string, string> {
    return { ...this.authHeaders, "Content-Type": "application/json" };
  }

  private get maxAttempts(): number {
    const retry = this.config.retry;
    if (retry === false) return 1;
    return Math.max(1, Math.floor(retry?.maxAttempts ?? DEFAULT_RETRY_MAX_ATTEMPTS));
  }

  private get maxTotalWaitMs(): number {
    const retry = this.config.retry;
    if (retry === false) return 0;
    return Math.max(0, retry?.maxTotalWaitMs ?? DEFAULT_RETRY_MAX_TOTAL_WAIT_MS);
  }

  /**
   * Send a request, retrying it as far as `policy` and the configured bounds
   * allow. Returns the first successful response; throws a {@link SandboxError}
   * for the last error response, or the network error itself.
   */
  private async request(
    url: string,
    policy: RetryPolicy,
    errorPrefix: string,
    makeInit: () => RequestInit,
    timeoutMs?: number,
  ): Promise<Response> {
    const maxAttempts = this.maxAttempts;
    const maxTotalWaitMs = this.maxTotalWaitMs;
    let waitedMs = 0;

    for (let attempt = 1; ; attempt++) {
      // The wait before the next attempt, or undefined when this failure is final.
      const nextWait = (retryAfterSeconds?: number): number | undefined => {
        if (attempt >= maxAttempts) return undefined;
        const waitMs =
          retryAfterSeconds != null
            ? retryAfterSeconds * 1000
            : BASE_BACKOFF_MS * 2 ** (attempt - 1);
        return waitedMs + waitMs <= maxTotalWaitMs ? waitMs : undefined;
      };

      let resp: Response;
      try {
        resp = await fetch(url, {
          ...makeInit(),
          signal: AbortSignal.timeout(timeoutMs ?? this.config.requestTimeout),
        });
      } catch (err) {
        // Only a failed connection is retried, and only for idempotent calls:
        // the request may have reached the service. A timeout is never retried.
        const waitMs =
          policy === "idempotent" && err instanceof TypeError ? nextWait() : undefined;
        if (waitMs === undefined) throw err;
        await sleep(waitMs);
        waitedMs += waitMs;
        continue;
      }

      if (resp.ok) return resp;

      const error = await this.toError(resp, policy, errorPrefix);
      const autoRetry =
        error.retryable && !(error.reason && ACCOUNT_LIMIT_REASONS.has(error.reason));
      const waitMs = autoRetry ? nextWait(error.retryAfterSeconds) : undefined;
      if (waitMs === undefined) throw error;
      await sleep(waitMs);
      waitedMs += waitMs;
    }
  }

  async get<T = any>(path: string, params?: Record<string, string>): Promise<T> {
    const resp = await this.request(this.buildUrl(path, params), "idempotent", "API error", () => ({
      method: "GET",
      headers: this.authHeaders,
    }));
    return this.handleWithDecrypt<T>(resp);
  }

  /**
   * POST a JSON body. By default the request is retried only when the service
   * refused it without acting on it (`"refusal"`); pass `retry: "idempotent"`
   * for calls that are safe to repeat and `retry: "never"` for calls that must
   * not be sent twice.
   */
  async post<T = any>(path: string, body?: any, opts?: RequestOptions): Promise<T> {
    let actualBody = body;
    if (this.e2eeKey && body != null) {
      const envelope = await encryptE2EEJSON(this.e2eeKey, body);
      actualBody = { _encrypted: envelope };
    }
    const jsonBody = actualBody != null ? JSON.stringify(actualBody) : undefined;

    const resp = await this.request(
      this.buildUrl(path),
      opts?.retry ?? "refusal",
      "API error",
      () => ({ method: "POST", headers: this.jsonHeaders, body: jsonBody }),
      opts?.timeoutMs,
    );
    return this.handleWithDecrypt<T>(resp);
  }

  async delete(path: string, params?: Record<string, string>): Promise<void> {
    const resp = await this.request(this.buildUrl(path, params), "idempotent", "API error", () => ({
      method: "DELETE",
      headers: this.authHeaders,
    }));
    // Drain the body so the connection can be reused.
    await resp.text();
  }

  async download(path: string, params?: Record<string, string>): Promise<Uint8Array> {
    const resp = await this.request(this.buildUrl(path, params), "idempotent", "Download error", () => ({
      method: "GET",
      headers: { "X-API-Key": this.config.apiKey || "" },
    }));
    return new Uint8Array(await resp.arrayBuffer());
  }

  async streamDownload(path: string, params?: Record<string, string>): Promise<ReadableStream<Uint8Array>> {
    const url = this.buildUrl(path, params);
    const resp = await fetch(url, {
      method: "GET",
      headers: { "X-API-Key": this.config.apiKey || "" },
    });
    if (!resp.ok) {
      throw await this.toError(resp, "idempotent", "Download error");
    }
    if (!resp.body) {
      throw new SandboxError("No response body for stream download");
    }
    return resp.body;
  }

  async getWithHeaders<T = any>(path: string, params?: Record<string, string>): Promise<{ data: T; headers: Headers }> {
    const resp = await this.request(this.buildUrl(path, params), "idempotent", "API error", () => ({
      method: "GET",
      headers: this.authHeaders,
    }));
    const data = await this.handle<T>(resp);
    return { data, headers: resp.headers };
  }

  /** Upload a file (multipart). Writing the same file twice is harmless, so this is retried as idempotent. */
  async upload(path: string, filePath: string, content: Uint8Array, filename: string): Promise<any> {
    const resp = await this.request(this.buildUrl(path), "idempotent", "API error", () => {
      // Rebuild FormData for each attempt since the body stream is consumed
      const form = new FormData();
      form.append("path", filePath);
      form.append("file", new Blob([content as BlobPart]), filename);
      return { method: "POST", headers: this.authHeaders, body: form };
    });
    return this.handle(resp);
  }

  async *streamSSE(path: string, params?: Record<string, string>): AsyncGenerator<StreamEvent> {
    const url = this.buildUrl(path, params);
    const resp = await fetch(url, {
      method: "GET",
      headers: {
        ...this.authHeaders,
        Accept: "text/event-stream",
      },
    });

    yield* this.parseSSE(resp);
  }

  async *streamSSEPost(
    path: string,
    body?: unknown,
    signal?: AbortSignal
  ): AsyncGenerator<StreamEvent> {
    const resp = await fetch(this.buildUrl(path), {
      method: "POST",
      headers: {
        ...this.jsonHeaders,
        Accept: "text/event-stream",
      },
      body: body != null ? JSON.stringify(body) : undefined,
      signal,
    });

    yield* this.parseSSE(resp);
  }

  async *streamSSEWithSignal(
    path: string,
    params?: Record<string, string>,
    signal?: AbortSignal
  ): AsyncGenerator<StreamEvent> {
    const url = this.buildUrl(path, params);
    const resp = await fetch(url, {
      method: "GET",
      headers: {
        ...this.authHeaders,
        Accept: "text/event-stream",
      },
      signal,
    });

    yield* this.parseSSE(resp);
  }

  private buildUrl(path: string, params?: Record<string, string>): string {
    const url = new URL(path, this.config.apiUrl);
    if (params) {
      for (const [key, val] of Object.entries(params)) {
        url.searchParams.set(key, val);
      }
    }
    return url.toString();
  }

  private async handle<T>(resp: Response): Promise<T> {
    if (!resp.ok) {
      throw await this.toError(resp, "never", "API error");
    }

    if (resp.status === 204) {
      return undefined as T;
    }

    const contentType = resp.headers.get("content-type") || "";
    if (contentType.includes("application/json")) {
      return resp.json() as Promise<T>;
    }

    return (await resp.text()) as T;
  }

  private async handleWithDecrypt<T>(resp: Response): Promise<T> {
    const data = await this.handle<T>(resp);
    if (this.e2eeKey && data && typeof data === "object" && "_encrypted" in data) {
      return decryptE2EEJSON<T>(this.e2eeKey, (data as any)._encrypted);
    }
    return data;
  }

  private async *parseSSE(resp: Response): AsyncGenerator<StreamEvent> {
    if (!resp.ok) {
      const { message, info } = await this.errorInfo(resp, "never");
      throw new StreamError(`Stream error ${resp.status}: ${message}`, resp.status, info);
    }

    const reader = resp.body?.getReader();
    if (!reader) throw new StreamError("No response body");

    const decoder = new TextDecoder();
    let buffer = "";

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() || "";

        for (const line of lines) {
          if (line.startsWith("data: ")) {
            try {
              yield JSON.parse(line.slice(6)) as StreamEvent;
            } catch {
              // Skip malformed events
            }
          }
        }
      }
    } finally {
      reader.releaseLock();
    }
  }

  /** Build the {@link SandboxError} for an error response. */
  private async toError(resp: Response, policy: RetryPolicy, prefix: string): Promise<SandboxError> {
    const { message, info } = await this.errorInfo(resp, policy);
    return new SandboxError(`${prefix} ${resp.status}: ${message}`, resp.status, info);
  }

  /** Read the message, `reason`, `detail` and `Retry-After` of an error response. */
  private async errorInfo(
    resp: Response,
    policy: RetryPolicy,
  ): Promise<{ message: string; info: SandboxErrorInfo }> {
    const raw = await resp.text();
    let message = raw || "request failed";
    let reason: string | undefined;
    let detail: string | undefined;

    try {
      const parsed = JSON.parse(raw);
      if (typeof parsed === "string") {
        message = parsed;
      } else if (parsed && typeof parsed === "object") {
        const obj = parsed as Record<string, unknown>;
        if (typeof obj.message === "string") message = obj.message;
        else if (typeof obj.error === "string") message = obj.error;
        if (typeof obj.reason === "string") reason = obj.reason;
        if (typeof obj.detail === "string") detail = obj.detail;
      }
    } catch {
      // Not JSON: keep the raw text.
    }

    return {
      message,
      info: {
        reason,
        detail,
        retryAfterSeconds: parseRetryAfter(resp.headers.get("retry-after")),
        retryable: isRetryable(policy, resp.status, reason),
      },
    };
  }
}
