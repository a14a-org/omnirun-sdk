---
"@omnirun/sdk": patch
---

Change the default preview domain from `claudebox.io` to `omnirun-preview.dev`. `sandbox.getHost(port)` now returns `https://<sandboxId>-<port>.omnirun-preview.dev` unless you pass `previewDomain` to `Sandbox.create`/`Sandbox.connect` or set `OMNIRUN_PREVIEW_DOMAIN`. The old default pointed at a domain we do not control.
