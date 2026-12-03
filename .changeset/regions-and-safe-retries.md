---
"@omnirun/sdk": minor
---

Add regions, richer errors and safe automatic retries.

- **Regions:** `Sandbox.create(template, { region })` chooses the region (`hel1`, `fsn1`); `sandbox.region` reports it (also after `Sandbox.connect`), `region` is part of `getInfo()` and `Sandbox.list()` entries, and `Sandbox.regions()` lists the regions with their health. `Sandbox.create` also accepts a single options object: `Sandbox.create({ template, region, ... })`.
- **Errors:** `SandboxError` (and `StreamError`) now carry `reason`, `detail`, `retryAfterSeconds` and `retryable` next to `status`. Class names and `instanceof` are unchanged. Download errors now carry `status` too.
- **Retries (behaviour change):** the SDK used to re-send any request once after 500/502/503/504, including sandbox creates and commands. Now `GET`/`DELETE`/idempotent calls are retried on network errors and 429/502/503/504; `Sandbox.create` only on 429 and on 503 `node_unavailable`/`no_healthy_node` (never after a 504 or a network error, when a sandbox may exist); command and code execution are never re-sent. `Retry-After` is honoured, within 3 attempts and 30 s of waiting by default. Configure with `retry: { maxAttempts, maxTotalWaitMs }` or switch off with `retry: false`. A 500 is no longer retried.
- **Commands:** a blocking `commands.run()` now waits for the command's own `timeout` (up to 3600 s) plus a 15-second margin instead of the general 60-second `requestTimeout`; `requestTimeout` in the run options overrides it. `runCode` accepts `{ requestTimeout }`.
- `sandbox.setTimeout()` returns the timeout that took effect.
