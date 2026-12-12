# ADR 0024: Unity Gateway agents

- **Status:** Accepted
- **Date:** 2026-12-10
- **Scope:** `server/agents/unitySource.ts`, `docs/spikes/unity-agents.md`

## Context

Databricks offers agents as Model Serving endpoints and, in Beta, as Unity Catalog agent services. The permission
model is the platform's: who can see and query an endpoint is decided by `CAN_QUERY`.

## Decision

**Model Serving agents are listed and invoked with the caller's token (OBO).** The endpoint list is filtered by the
platform, and `/serving-endpoints/responses` enforces `CAN_QUERY` with the same token, so the app decides nothing about
access. A 403 hides that card for that person for ten minutes (a per-user, in-process cache). The app's service
principal is never used, redirects are not followed so a token cannot leave the host, and upstream text is never
forwarded to the model or a log.

**UC agent services sit behind a probe.** The documentation (Beta, 2026-09-11) says runtime invocation is not
available, and the spike found no route that resolves a service by name. `AGENT_SERVICE_INVOCATION` is therefore
empty: those cards are not listed, resolved or invoked. The day a probe finds an invocation route, the adapter is added
behind it.

## Consequences

- Nothing in the app can grant or widen access to a serving agent.
- The task string that marks an agent endpoint is the one place to edit if a live agent endpoint says otherwise.

## Rejected

- **Listing and invoking with the service principal.** It would bypass Unity Catalog permissions for every user.

## Rollback

`agents_catalog_enabled` set to `false` hides all sources, including this one.
