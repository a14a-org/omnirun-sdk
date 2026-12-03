/** Machine-readable details the service sends with an error response. */
export interface SandboxErrorInfo {
  /** Stable machine-readable reason, e.g. `"no_capacity"` or `"node_unavailable"`. */
  reason?: string;
  /** Extra detail some refusals carry (e.g. the budget behind `no_capacity`). For information only. */
  detail?: string;
  /** Parsed `Retry-After` header in seconds, when the service sent one. */
  retryAfterSeconds?: number;
  /** Whether sending the same request again is safe under the SDK's retry rules. */
  retryable?: boolean;
}

export class SandboxError extends Error {
  /** HTTP status code that produced this error, if applicable. */
  status?: number;
  /**
   * Stable machine-readable reason from the service (`no_capacity`,
   * `node_unavailable`, `unknown_region`, `approval_required`, ...).
   * Branch on `status` and `reason`, never on `message`.
   */
  reason?: string;
  /** Extra detail some refusals carry. For information only; do not branch on it. */
  detail?: string;
  /** Seconds the service asked to wait before retrying (`Retry-After`), or `undefined`. */
  retryAfterSeconds?: number;
  /**
   * `true` when sending the same request again is safe: the service refused it
   * without doing anything (or the call is idempotent). `false` when the
   * request may have taken effect (e.g. `502 node_connection_lost` on a
   * command, `504` on a create) or when retrying cannot help (4xx).
   */
  retryable: boolean;

  constructor(message: string, status?: number, info?: SandboxErrorInfo) {
    super(message);
    this.name = "SandboxError";
    this.status = status;
    this.reason = info?.reason;
    this.detail = info?.detail;
    this.retryAfterSeconds = info?.retryAfterSeconds;
    this.retryable = info?.retryable ?? false;
  }
}

export class SandboxNotFoundError extends SandboxError {
  constructor(sandboxId: string) {
    super(`Sandbox ${sandboxId} not found`, 404);
    this.name = "SandboxNotFoundError";
  }
}

export class CommandExitException extends SandboxError {
  stdout: string;
  stderr: string;
  exitCode: number;

  constructor(stdout: string, stderr: string, exitCode: number) {
    super(`Command exited with code ${exitCode}: ${stderr || stdout}`);
    this.name = "CommandExitException";
    this.stdout = stdout;
    this.stderr = stderr;
    this.exitCode = exitCode;
  }
}

export class StreamError extends SandboxError {
  constructor(message: string, status?: number, info?: SandboxErrorInfo) {
    super(message, status, info);
    this.name = "StreamError";
  }
}

export class TimeoutError extends SandboxError {
  constructor(message: string) {
    super(message);
    this.name = "TimeoutError";
  }
}
