# Spike: Unity / Model Serving agents and A2A (agents-t0)

Date: 2026-12-08. Workspace profile `fe-vm-lojinha-do-tio-pedro`. Probe: `scripts/spikes/unity-agents-probe.mjs`.
Raw result for user A: `docs/spikes/unity-agents-result-user-a.json` (statuses, error codes and field names only, no tokens, no bodies, no e-mails).
User B (the second user): pending. Commands in `docs/spikes/unity-agents-run-as-user-b.md`.

## How to read this
- **Observed** means a live call, with the status shown. **Docs** means read from official documentation, not observed.
- **A** is the CLI identity of the profile. A is a workspace **admin** (SCIM groups `admins`, `users`), which matters: an admin has implicit `CAN_MANAGE` on every serving endpoint, so A can never show a denial. Denial needs B, who must be a non-admin.
- The token used is the CLI's own U2M token, not an Apps OBO token. It does not carry the narrow scope set the deployed app gets, so scope-related questions (3 and 5) have a caveat below.
- **SP** is the app's service principal. Its credentials are not available to this task and no secret was minted, so the SP column is not observed.
- No agent endpoint and no agent service exists in the workspace, and none was created (see "Not done").

## Fixtures (all deleted)
Two serving endpoints of type external model (no compute, no GPU): `aiprism-t0-open` (`users` group granted `CAN_QUERY`) and `aiprism-t0-closed` (creator and `admins` only). Their upstream key is a dummy, so a call that passes authorization ends in an upstream `401 CUSTOMER_UNAUTHORIZED` from the provider. That is the "authorization passed" signal. A `403` or `PERMISSION_DENIED` would be the "denied" signal. They are created and deleted with `--fixtures setup|teardown` (admin only). Both are deleted now, and the cycle was tested.

## The six answers

| # | Question | A (observed) | B | SP |
|---|---|---|---|---|
| 1 | `GET /api/2.0/serving-endpoints` lists only visible endpoints? Which `task` values? | 200, 58 endpoints. Tasks: `llm/v1/chat` 53, `llm/v1/embeddings` 3, `llm/v1/systemone` 1, `null` 1 (a custom UC model endpoint). **No endpoint with an `agent/*` task exists here.** The admin sees both fixtures, including the closed one. | pending | not observed |
| 2 | `POST /serving-endpoints/{name}/invocations` and `/serving-endpoints/responses` with the user's token enforce `CAN_QUERY`? | Both fixtures: 401 `CUSTOMER_UNAUTHORIZED` from the upstream provider on both paths, so the platform let A through (admin). A nonexistent name gives 404 `ENDPOINT_NOT_FOUND`. `/responses` routes by `model` in the body and reaches the same endpoint. | pending: expect the open one to pass authorization and the closed one to be denied | not observed |
| 3 | `agent-services` list or read with OBO, with the SP? `effective-permissions/AGENT_SERVICE/<name>?principal=`? | `GET /api/2.1/unity-catalog/agent-services` is 200 with `{}` (zero agent services), and per schema (7 schemas) 200 with zero. `permissions/AGENT_SERVICE/<x>` and `effective-permissions/AGENT_SERVICE/<x>` are accepted as a securable type and fail only on the missing object (400 `Segment 'AGENT_SERVICE/<x>' not found`). The effective-permissions call itself works for a catalog (200, `privilege_assignments`) with `principal=<email>`. `principal=users` is rejected (404 `PRINCIPAL_DOES_NOT_EXIST`): it must be a user e-mail, a group UC knows, or an SP application id. | pending | not observed (needs SP credentials) |
| 4 | Any gateway invocation path for agent services? | None found. `/ai-gateway/agent-services/...` is classified "unmanaged api" (400). `/api/2.1/unity-catalog/agent-services/<n>:invoke` does not exist (404 `ENDPOINT_NOT_FOUND`). `/ai-gateway/openai/v1/responses` is a real route and answered 404 `'<name>' does not exist` for an agent-service name, so it resolves models and serving endpoints by name, not agent services. Docs: "Runtime invocation is not available" in the Beta. | n/a | n/a |
| 5 | Does a Databricks App accept the user's token for an A2A call? | With A's bearer token: `GET <app>/` 200 `text/html`, `GET <app>/api/health` 200 JSON. Without a token: 401 (not a redirect). So the Apps proxy authenticates a direct bearer call. The app serves no agent card: `/.well-known/agent-card.json` and `/.well-known/agent.json` return the SPA's HTML (200 `text/html`), which is not a card. | pending (needs an app where B has `CAN_USE`) | not observed |
| 6 | SCIM `/Me` groups contain `users` for a workspace member? | 200, groups `admins` and `users`. Path is `/api/2.0/preview/scim/v2/Me` (`/api/2.0/scim/v2/Me` is 404). | pending (the script reports `hasUsersGroup`) | n/a |

## What this means for the design (§6 of design-agents.md)
1. **Task value is still unverified live.** The docs say agents on Model Serving are queried with `POST /serving-endpoints/responses` (`model` and `input`; legacy agents `/chat/completions` or `/{name}/invocations`). They do not state the `task` string, so `agent/v1/responses` in the design is from the earlier docs research, not observed. The listing filter must not depend on it alone. Safer: list all endpoints the user can see and mark an endpoint as an agent by its task prefix `agent/` (any version), with an admin-curated allowlist as the fallback. Needs a real agent endpoint to settle (a Knowledge Assistant or Supervisor from Agent Bricks).
2. **Enforcement is by the platform, but only B can prove it.** The probe is built so one run by a non-admin B fills Q1 and Q2 with no change. If B's list shows the closed fixture, then listing is not filtered and the card must be hidden by the invocation 403 (the design already allows that: "a 403 hides the card").
3. **UC agent services:** nothing to list in this workspace, and no runtime invocation path exists. Keep the design's capability probe and ship the source as a listing-only "preview" at most. No agent service was created: creation needs `agent_service_type` plus a UC connection (the API returned `agent_service_type is required` for an empty body), and the docs say it cannot be invoked anyway.
4. **App OBO for A2A:** the proxy accepts a bearer token directly (401 without). Not yet shown: that an Apps OBO token with the app's narrow scopes is accepted by another app, and which scope that needs. This is the part that matters for `databricks-obo`, and needs a token minted with those scopes. Treat as open until B or the user runs it from inside the deployed app.
5. **Effective permissions with the SP:** works for catalogs with a user e-mail or SP application id as `principal`, so the design's SP-side check is viable in shape. Whether the SP itself may call it (it needs `MANAGE`-level rights on the securable) was not tested.

## Not done, and why
- No second-user observation (B): no token, by design.
- No SP observation: credentials not available, no secret minted.
- No agent endpoint or agent service created: Agent Bricks and agent services need compute and a connection; outside "no GPU, smallest size" and "no new compute where permissions suffice".
- No deployment. The App check used the already deployed `ai-prism` app (read-only calls to `/` and `/api/health`, plus the two agent-card paths).
- Token scope: the CLI token is not an Apps OBO token. `all-apis` was never requested by this task (the CLI profile's own login was reused).

## Cleanup status
Workspace: `aiprism-t0-open` and `aiprism-t0-closed` deleted (verified by listing). Local: `/tmp/aiprism-t0-scratch` removed.
