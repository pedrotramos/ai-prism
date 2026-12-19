### Security

- **Upload admission control (C-04)**: chat and project uploads are capped in bytes per request (`UPLOAD_MAX_REQUEST_MB`, default 200), per user while parsing (`UPLOAD_MAX_PARSING_PER_USER`, default 3) and per process in memory (`UPLOAD_MAX_INFLIGHT_MB`, default 640), enforced while the body streams (`server/middleware/uploadGuard.ts`). Over the cap is 413 `upload_too_large`; over the user or process budget is 503 `upload_busy` with `Retry-After`. Budgets are per app instance.
- **zod 4.6.6 and a cap on agent tools (C-12)**: bumps zod past GHSA-mrhx-c7xc-m3w5 and refuses an agent node's `tools` list over `MAX_AGENT_TOOLS` by length, before any item is validated (`shared/agentGraph.ts`).
