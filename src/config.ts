/** Bounds for automatic retries. See the README for which requests are retried. */
export interface RetryOptions {
  /** Maximum number of attempts per request, including the first. Default `3`. `1` disables retries. */
  maxAttempts?: number;
  /** Maximum total time in milliseconds spent waiting between attempts of one request. Default `30000`. */
  maxTotalWaitMs?: number;
}

export const DEFAULT_RETRY_MAX_ATTEMPTS = 3;
export const DEFAULT_RETRY_MAX_TOTAL_WAIT_MS = 30_000;

/** Connection options for OmniRun API calls. */
export interface ConnectionConfig {
  apiUrl: string;
  apiKey: string;
  requestTimeout: number;
  /** Automatic retry bounds, or `false` to switch automatic retries off. */
  retry?: RetryOptions | false;
}

/** Resolves runtime config from explicit options, env vars, and defaults. */
export function resolveConfig(opts?: {
  apiUrl?: string;
  apiKey?: string;
  requestTimeout?: number;
  retry?: RetryOptions | false;
}): ConnectionConfig {
  return {
    apiUrl:
      opts?.apiUrl ||
      (typeof process !== "undefined"
        ? process.env.OMNIRUN_API_URL
        : undefined) ||
      "https://api.omnirun.io",
    apiKey:
      opts?.apiKey ||
      (typeof process !== "undefined"
        ? process.env.OMNIRUN_API_KEY
        : undefined) ||
      "",
    requestTimeout: opts?.requestTimeout ?? 60_000,
    retry: opts?.retry,
  };
}
