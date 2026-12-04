<p align="center">
  <a href="https://omnirun.io">
    <h1 align="center">@omnirun/sdk</h1>
  </a>
</p>

<p align="center">
  <strong>TypeScript SDK for OmniRun cloud sandboxes.</strong>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@omnirun/sdk"><img src="https://img.shields.io/npm/v/@omnirun/sdk" alt="npm"></a>
  <a href="https://omnirun.io/docs"><img src="https://img.shields.io/badge/docs-omnirun.io-blue" alt="Documentation"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-green" alt="License"></a>
</p>

---

## Install

```bash
npm install @omnirun/sdk
```

## Quick Start

```ts
import { Sandbox } from "@omnirun/sdk";

// Create a sandbox (Firecracker microVM)
const sbx = await Sandbox.create("python-3.11", {
  apiKey: process.env.OMNIRUN_API_KEY,
});

// Run a command
const result = await sbx.commands.run("python3 -c \"print('hello from sandbox')\"");
console.log(result.stdout); // "hello from sandbox\n"

// Clean up
await sbx.kill();
```

## Desktop Sandbox

Control a full Linux desktop environment with mouse, keyboard, and screenshots.

```ts
const sbx = await Sandbox.create("desktop", {
  apiKey: process.env.OMNIRUN_API_KEY,
});

// Take a screenshot
const png = await sbx.desktop.screenshot();

// Click and type
await sbx.desktop.leftClick(100, 200);
await sbx.desktop.type("Hello world");
await sbx.desktop.press("Enter");

// Get screen dimensions
const screen = await sbx.desktop.getScreen();
console.log(`${screen.width}x${screen.height}`);

await sbx.kill();
```

## Encrypted Transport to the Sandbox

Bootstrap a client keypair and encrypt payloads in transit to the sandbox.

> **Confidentiality scope:** payloads are encrypted in transit and the worker
> decrypts them in order to execute commands and code. Confidentiality therefore
> terminates at the worker — this is encrypted transport, not zero-knowledge
> end-to-end encryption. The operator running the sandbox can observe decrypted
> payloads.

```ts
const sbx = await Sandbox.create("python-3.11", {
  apiKey: process.env.OMNIRUN_API_KEY,
  e2ee: true,
});

console.log(sbx.e2ee?.clientPublicKey);
console.log(sbx.e2ee?.serverPublicKey);
```

See `docs/E2EE-PROTOCOL-SCAFFOLD.md` for protocol details.

## Regions

A sandbox runs in one region. Pass `region` on create; without it the service
uses its default region (`hel1`). `Sandbox.regions()` lists the regions.

```ts
const regions = await Sandbox.regions();
// [{ id: "fsn1", default: false, healthy: true }, { id: "hel1", default: true, healthy: true }]

const sbx = await Sandbox.create("python-3.11", { region: "fsn1" });
console.log(sbx.region); // "fsn1"

// The single-object form works too:
const other = await Sandbox.create({ template: "node-20", region: "hel1" });
```

`sbx.region` is also set by `Sandbox.connect()`, and `region` is part of
`sbx.getInfo()` and of every entry of `Sandbox.list()`. It is `undefined` on a
self-hosted service without regions. There is no fallback to another region: a
full region answers `429 no_capacity`, a region without a healthy node
`503 no_healthy_node`, and an unknown name `400 unknown_region`.

## Commands

```ts
const result = await sbx.commands.run("make test", { timeout: 1800 });
console.log(result.exitCode, result.stdout, result.stderr);
```

- `exitCode` is the one documented property for the exit code, on command,
  code and process results. (The service sends it as both `exit_code` and
  `exitCode`; the SDK reads either.) A non-zero exit of `commands.run()` throws
  `CommandExitException`, which carries `exitCode`, `stdout` and `stderr`.
- `timeout` is in seconds (default 60, at most 3600). A blocking
  `commands.run()` waits for the command for that long plus a 15-second
  margin, whatever the general `requestTimeout` is. Pass `requestTimeout`
  (milliseconds) in the run options to set the HTTP timeout of one call
  yourself. `sbx.runCode(code, language, { requestTimeout })` takes the same
  option; without it, code runs use the general `requestTimeout` (60 s).

## Errors

API errors are thrown as `SandboxError` (or a subclass: `SandboxNotFoundError`,
`StreamError`). Branch on `status` and `reason`, never on `message`.

| Property | Meaning |
|----------|---------|
| `status` | HTTP status code |
| `reason` | Stable machine-readable reason, when the service sends one |
| `detail` | Extra information on some refusals (for example the budget behind `no_capacity`); do not branch on it |
| `retryAfterSeconds` | The `Retry-After` header as a number of seconds, or `undefined` |
| `retryable` | `true` when sending the same request again is safe (see [Retries](#retries)) |

```ts
import { Sandbox, SandboxError } from "@omnirun/sdk";

try {
  await Sandbox.create("python-3.11", { region: "fsn1" });
} catch (err) {
  if (err instanceof SandboxError && err.reason === "no_capacity") {
    console.log(`region is full, try again in ${err.retryAfterSeconds}s`);
  } else {
    throw err;
  }
}
```

Reasons you can expect:

| Status | `reason` | Meaning |
|--------|----------|---------|
| 400 | `unknown_region` | The `region` does not exist |
| 402 | none | The account's credit limit is used up |
| 403 | `approval_required`, `account_suspended` | The request needs an approved account; the account is suspended |
| 429 | `no_capacity` | The region cannot take the sandbox right now |
| 429 | `per_user_sandbox_limit`, `per_user_ram_limit` | Your own sandboxes use your limit: end one first |
| 429 | `rate_limited`, `create_rate_limited` | Slow down |
| 502 | `node_connection_lost` | The connection broke while a command or code was running. It may have run: check before running it again |
| 503 | `node_unavailable`, `no_healthy_node` | The node is restarting or unreachable. Nothing was done; an existing sandbox is not gone, keep its id |
| 504 | `node_timeout` | The node did not answer in time |

Network failures and request timeouts are not wrapped: they surface as the
error `fetch` throws (`TypeError`, or a `TimeoutError` `DOMException`).

## Retries

The SDK retries a failed request only when sending it again cannot do
something twice.

| Request | Retried automatically on | Never retried on |
|---------|--------------------------|------------------|
| `GET`, `DELETE` and idempotent POSTs (`setTimeout`, text/batch/binary file writes, `makeDir`, signed URLs) | network errors, 429, 502, 503, 504 | other statuses (400, 401, 403, 404, 500, ...), request timeouts |
| `Sandbox.create()` (`POST /sandboxes`) | 429 (`no_capacity`, rate limits), 503 `node_unavailable`, 503 `no_healthy_node`: nothing was created | 504 `node_timeout`, 502, 500, a 503 without one of those reasons, network errors, request timeouts: a sandbox may exist |
| Command and code execution (`commands.run()`, `runCode()`, `contexts.execute()`), `sendStdin()`, PTY input | never | everything, including 502 `node_connection_lost`: the command may have run |
| Other POSTs (pause, resume, exposures, webhooks, PTY create, rename, ...) | 429, 503 `node_unavailable`, 503 `no_healthy_node` | 502, 504, network errors |
| Streams (command output, file watch, streamed downloads) | never | everything |

- The wait before a retry is the service's `Retry-After`; without one it is
  250 ms, doubling per attempt.
- Bounds: at most 3 attempts per request and at most 30 seconds of waiting in
  total. A retry whose wait would pass the total is not made; the error is
  thrown at once.
- A 429 for your own limit (`per_user_sandbox_limit`, `per_user_ram_limit`) is
  not retried automatically, because waiting does not help until one of your
  sandboxes ends. Its `retryable` is still `true`.
- `error.retryable` follows the same table, so it tells you whether your own
  retry is safe. After a `504` or a network error on `Sandbox.create()`, look
  at `Sandbox.list()` before creating again.

Configure or switch off retries per call site:

```ts
// More patience
await Sandbox.create("python-3.11", { retry: { maxAttempts: 5, maxTotalWaitMs: 120_000 } });

// No automatic retries at all
const sbx = await Sandbox.create("python-3.11", { retry: false });
await Sandbox.connect(sbx.sandboxId, { retry: false });
```

The setting given to `Sandbox.create()` / `Sandbox.connect()` applies to every
call made through that sandbox object. `Sandbox.list()`, `Sandbox.regions()`
and `new LLM({ ... })` take the same `retry` option.

## Files

```ts
// Write and read files
await sbx.files.write("/tmp/input.txt", "hello");
const content = await sbx.files.read("/tmp/input.txt");
const bytes = await sbx.files.read("/tmp/input.txt", "bytes");

// Signed URLs for moving artifacts across the sandbox boundary
const uploadUrl = await sbx.uploadUrl("/tmp/report.json");
const downloadUrl = await sbx.downloadUrl("/tmp/report.json");
```

## Streaming

```ts
const command = await sbx.commands.run(
  "for i in 1 2 3; do echo $i; sleep 1; done",
  { background: true },
);

for await (const event of command) {
  if (event.type === "stdout") {
    process.stdout.write(event.data ?? "");
  }
}
```

## Production Controls

```ts
// Metrics
const metrics = await sbx.production.metrics();
const snapshots = await sbx.production.metricsSnapshots();
```

### Network policy (read the caveats)

Outbound network access from a sandbox is **open by default**. A network
policy only enforces a domain allowlist when you opt in to the SNI proxy, and
even then it covers **HTTPS (TCP/443) only**:

```ts
const sbx = await Sandbox.create("python-3.11", {
  network: {
    allowDomains: ["api.openai.com"],
    sniProxy: true, // required for allowDomains to be enforced
  },
});
```

- With `sniProxy: true`, outbound TCP/443 is routed through a TLS-SNI filter
  that only forwards hostnames in `allowDomains`. Plain HTTP (port 80), DNS,
  UDP and other TCP ports are **not** restricted by this policy, and
  `denyDomains` / `allowIPs` / `denyIPs` are ignored. The server must have the
  `omni-sniproxy` binary configured, otherwise sandbox creation fails.
- `sniProxyLogOnly: true` (with `sniProxy: true`) forwards everything and only
  logs observed hostnames, to help you build an allowlist.
- Without `sniProxy`, `allowDomains` is **not** an allowlist: domains and IPs
  are resolved to IP firewall rules that do not constrain the guest VM's own
  traffic. Do not rely on it for isolation.
- `sniProxy` is currently accepted only at creation. `sbx.production.setNetworkPolicy()`
  throws if you pass it, rather than silently applying nothing.

## Preview URLs

Use the exposures API to get a routable URL for a port inside the sandbox:

```ts
const url = await sbx.getPreviewUrl(3000); // reuses a live public exposure or creates one
const exposure = await sbx.expose(3000, { ttlSeconds: 900 }); // full ExposureInfo
```

`sbx.getHost(port)` is **deprecated**: it builds the legacy
`{sandboxId}-{port}.<domain>` hostname, which hosted OmniRun no longer routes.
It now has no default domain and throws unless you pass `previewDomain` (or set
`OMNIRUN_PREVIEW_DOMAIN`) for a self-hosted proxy that still serves that pattern.

## LLM Proxy

OpenAI-compatible LLM proxy with per-user spend tracking.

```ts
import { LLM } from "@omnirun/sdk";

const llm = new LLM({ apiKey: process.env.OMNIRUN_API_KEY });

// Chat completion
const response = await llm.chatCompletion({
  model: "gpt-4o",
  messages: [{ role: "user", content: "Hello!" }],
});
console.log(response.choices[0].message.content);

// Streaming
for await (const chunk of llm.streamChatCompletion({
  model: "gpt-4o",
  messages: [{ role: "user", content: "Tell me a joke" }],
})) {
  process.stdout.write(chunk);
}

// Usage tracking
const usage = await llm.getUsage();
console.log(`Remaining: ${usage.remainingCents / 100} USD`);
```

## API Overview

### Sandbox

| Method | Description |
|--------|-------------|
| `Sandbox.create(template, opts)` | Create a new sandbox |
| `Sandbox.connect(sandboxId, opts)` | Connect to an existing sandbox |
| `Sandbox.list(opts)` | List all sandboxes |
| `Sandbox.regions(opts)` | List the regions and their health |
| `sbx.region` | Region the sandbox runs in |
| `sbx.setTimeout(seconds)` | Move the sandbox's end; returns the timeout that took effect |
| `sbx.pause()` / `sbx.resume()` | Pause and resume the VM |
| `sbx.kill()` | Destroy the sandbox |

### Namespaces

| Namespace | Key Methods | Description |
|-----------|-------------|-------------|
| `sbx.commands` | `run()`, `list()` | Run shell commands, stream output |
| `sbx.files` | `read()`, `write()`, `list()`, `remove()` | Read, write, and manage files |
| `sbx.pty` | `create()`, `resize()`, `write()` | Interactive terminal (PTY) sessions |
| `sbx.contexts` | `create()`, `execute()` | Persistent interpreter contexts (REPL) |
| `sbx.desktop` | `screenshot()`, `leftClick()`, `type()`, `press()` | Desktop GUI interaction |
| `sbx.exposures` | `create()`, `list()`, `get()`, `refresh()`, `close()` | Port exposure and preview URLs (see also `sbx.getPreviewUrl()`) |
| `sbx.production` | `setNetworkPolicy()`, `metrics()` | Network policies and monitoring |
| `sbx.webhooks` | `create()`, `list()`, `delete()` | Webhook registration |
| `LLM` | `chatCompletion()`, `streamChatCompletion()`, `listModels()` | LLM inference gateway |

## Configuration

The SDK resolves configuration in this order:

1. Explicit options passed to SDK methods
2. Environment variables: `OMNIRUN_API_URL`, `OMNIRUN_API_KEY`
3. Default API URL: `https://api.omnirun.io`

Options: `apiKey`, `apiUrl`, `requestTimeout` (milliseconds, default 60000)
and `retry` (`{ maxAttempts, maxTotalWaitMs }` or `false`, see
[Retries](#retries)).

## Related

- Python SDK -- not published yet. Do not install the PyPI package `omnirun`: it belongs to an unrelated project.
- [Examples](https://github.com/a14a-org/omnirun-examples) -- 11 practical examples
- [CLI](https://www.npmjs.com/package/@omnirun/cli) -- `npm install -g @omnirun/cli`
- [Documentation](https://omnirun.io/docs)

## License

MIT
