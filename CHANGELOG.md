# Changelog

## 0.7.0

### Minor Changes

- 2132c88: Add regions, richer errors and safe automatic retries.
  
  - **Regions:** `Sandbox.create(template, { region })` chooses the region (`hel1`, `fsn1`); `sandbox.region` reports it (also after `Sandbox.connect`), `region` is part of `getInfo()` and `Sandbox.list()` entries, and `Sandbox.regions()` lists the regions with their health. `Sandbox.create` also accepts a single options object: `Sandbox.create({ template, region, ... })`.
  - **Errors:** `SandboxError` (and `StreamError`) now carry `reason`, `detail`, `retryAfterSeconds` and `retryable` next to `status`. Class names and `instanceof` are unchanged. Download errors now carry `status` too.
  - **Retries (behaviour change):** the SDK used to re-send any request once after 500/502/503/504, including sandbox creates and commands. Now `GET`/`DELETE`/idempotent calls are retried on network errors and 429/502/503/504; `Sandbox.create` only on 429 and on 503 `node_unavailable`/`no_healthy_node` (never after a 504 or a network error, when a sandbox may exist); command and code execution are never re-sent. `Retry-After` is honoured, within 3 attempts and 30 s of waiting by default. Configure with `retry: { maxAttempts, maxTotalWaitMs }` or switch off with `retry: false`. A 500 is no longer retried.
  - **Commands:** a blocking `commands.run()` now waits for the command's own `timeout` (up to 3600 s) plus a 15-second margin instead of the general 60-second `requestTimeout`; `requestTimeout` in the run options overrides it. `runCode` accepts `{ requestTimeout }`.
  - `sandbox.setTimeout()` returns the timeout that took effect.

## 0.6.1

### Patch Changes

- 53095fc: Change the default preview domain from `claudebox.io` to `omnirun-preview.dev`. `sandbox.getHost(port)` now returns `https://<sandboxId>-<port>.omnirun-preview.dev` unless you pass `previewDomain` to `Sandbox.create`/`Sandbox.connect` or set `OMNIRUN_PREVIEW_DOMAIN`. The old default pointed at a domain we do not control.

## 0.6.0

### Minor Changes

- Add Desktop class for GUI sandbox control (screenshot, mouse, keyboard, screen). Implement full E2EE payload encryption with AES-256-GCM. Add HTTP transport security warnings.

## 0.5.0

### Minor Changes

- a42b442: Add LLM proxy client with streaming support. New `LLM` class provides `chatCompletion()`, `streamChatCompletion()`, `listModels()`, and `getUsage()` methods for the OpenAI-compatible LLM proxy endpoint.

## 0.4.0

### Minor Changes

- 9d4a061: Add automatic retry on transient server errors (500/502/503) for POST and upload requests, fixing intermittent binary file write failures. Add Exposures API for managing sandbox preview URLs. Fix E2EE test compatibility with Node 18.

All notable changes to this project will be documented in this file.

## 0.3.0 - 2026-03-04

- First standalone release of `@omnirun/sdk`.
- Full sandbox SDK surface extracted from OmniRun monorepo.
- API contract fixes for metadata filters and context stream execution.
- Added Changesets and CI/publish workflows.
