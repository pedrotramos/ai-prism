### Changed

- **AppKit upgraded from 0.76.1 to 0.115.2** (pinned exact). The `server()` options, `createApp` options, `prependMiddleware` seam on the Express 4 router, `disableInternalTelemetry` and the 10 s per plugin / 15 s total shutdown budget are unchanged for how AI Prism uses them. The server bundle now leaves AppKit's optional `@mlflow/core` peer (used only by the agents plugin, which AI Prism does not enable) external instead of failing to resolve it. The Databricks SDK in this AppKit rejects a `DATABRICKS_CONFIG_FILE` that names a missing file; the Apps runtime does not set it, and the boot test now points it at an empty file.

### Security

- **zod is 4.6.7 everywhere**: the root pin moves from 4.4.3 to 4.6.7 (the version AppKit 0.115.2 pins), so `npm ls zod --all` shows a single zod and nothing below 4.6.6.
