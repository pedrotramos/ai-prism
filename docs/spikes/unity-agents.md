# Spike: Unity / Model Serving agents and A2A (agents-t0)

Date: 2026-12-08. Workspace profile `fe-vm-lojinha-do-tio-pedro`. Probe: `scripts/spikes/unity-agents-probe.mjs`.
Raw result for user A: `docs/spikes/unity-agents-result-user-a.json` (statuses, error codes and field names only, no tokens, no bodies, no e-mails).
**User B** (decision D105/D106: no second person): the same person as A, **without admin, in a throwaway FEVM workspace** that was deleted afterwards. See "What B proves and does not prove". `docs/spikes/unity-agents-run-as-user-b.md` stays for a future run with a real second person.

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
| 1 | `GET /api/2.0/serving-endpoints` lists only visible endpoints? Which `task` values? | 200, 58 endpoints. Tasks: `llm/v1/chat` 53, `llm/v1/embeddings` 3, `llm/v1/systemone` 1, `null` 1 (a custom UC model endpoint). **No endpoint with an `agent/*` task exists here.** The admin sees both fixtures, including the closed one. | Throwaway workspace, non-admin: 200, **56 endpoints, the closed fixture is not listed**, the open one is. GET of the closed one: 403 `PERMISSION_DENIED` ("does not have permission 'View'"). Same task histogram as A: no `agent/*`. | not observed |
| 2 | `POST /serving-endpoints/{name}/invocations` and `/serving-endpoints/responses` with the user's token enforce `CAN_QUERY`? | Both fixtures: 401 `CUSTOMER_UNAUTHORIZED` from the upstream provider on both paths, so the platform let A through (admin). A nonexistent name gives 404 `ENDPOINT_NOT_FOUND`. `/responses` routes by `model` in the body and reaches the same endpoint. | Open: both paths reach the upstream provider (401 `CUSTOMER_UNAUTHORIZED`, i.e. authorization passed). **Closed: 403 `PERMISSION_DENIED` on `/invocations` and on `/serving-endpoints/responses`.** So `CAN_QUERY` is enforced on both paths with the user's own token. | not observed |
| 3 | `agent-services` list or read with OBO, with the SP? `effective-permissions/AGENT_SERVICE/<name>?principal=`? | `GET /api/2.1/unity-catalog/agent-services` is 200 with `{}` (zero agent services), and per schema (7 schemas) 200 with zero. `permissions/AGENT_SERVICE/<x>` and `effective-permissions/AGENT_SERVICE/<x>` are accepted as a securable type and fail only on the missing object (400 `Segment 'AGENT_SERVICE/<x>' not found`). The effective-permissions call itself works for a catalog (200, `privilege_assignments`) with `principal=<email>`. `principal=users` is rejected (404 `PRINCIPAL_DOES_NOT_EXIST`): it must be a user e-mail, a group UC knows, or an SP application id. | Same as A: list 200 and empty. Effective-permissions on a catalog 200. | not observed (needs SP credentials) |
| 4 | Any gateway invocation path for agent services? | None found. `/ai-gateway/agent-services/...` is classified "unmanaged api" (400). `/api/2.1/unity-catalog/agent-services/<n>:invoke` does not exist (404 `ENDPOINT_NOT_FOUND`). `/ai-gateway/openai/v1/responses` is a real route and answered 404 `'<name>' does not exist` for an agent-service name, so it resolves models and serving endpoints by name, not agent services. Docs: "Runtime invocation is not available" in the Beta. | n/a | n/a |
| 5 | Does a Databricks App accept the user's token for an A2A call? | With A's bearer token: `GET <app>/` 200 `text/html`, `GET <app>/api/health` 200 JSON. Without a token: 401 (not a redirect). So the Apps proxy authenticates a direct bearer call. The app serves no agent card: `/.well-known/agent-card.json` and `/.well-known/agent.json` return the SPA's HTML (200 `text/html`), which is not a card. | See "Question 5, observed" below (throwaway app, admin session). Not repeated as non-admin. | not observed |
| 6 | SCIM `/Me` groups contain `users` for a workspace member? | 200, groups `admins` and `users`. Path is `/api/2.0/preview/scim/v2/Me` (`/api/2.0/scim/v2/Me` is 404). | 200, groups `['users']`, `hasUsersGroup: true`, `isAdmin: false`. | n/a |

## Question 5, observed (throwaway app, round 1 workspace, admin session)
A minimal Python app was deployed in a throwaway workspace with `user_api_scopes: [serving.serving-endpoints]` (Apps adds `iam.access-control:read` and `iam.current-user:read`; `all-apis` was never requested). It echoed header presence and decisions only, never values.
- A direct call with the user's bearer token: 200. Without a token: 302 to login (on the lojinha `ai-prism` app it was 401).
- The app got `x-forwarded-access-token`, `x-forwarded-email` and `x-forwarded-user`, and **no** `Authorization` header. The forwarded identity matched the caller (hash compared).
- The forwarded token carries only the app's scopes: SCIM `/Me` and the serving-endpoint list returned 200; the SQL warehouses list returned 403 "does not have required scopes: sql".
- **App to app:** the app called its own public URL with the forwarded token as `Bearer`. That returned 200, and the callee again received an identity token. This is the shape `databricks-obo` needs: an app can forward the user's OBO token to another Databricks App, and the callee sees the same user. Caveat: it was the same app calling itself, not a second app with a separate service principal. The callee's own scope list was not varied.
- Read in docs, not observed: the app reads the user's token from `x-forwarded-access-token`; scopes limit what a user-authorized app may do.

## What B proves and does not prove
- B is the same person as A, removed from the workspace `admins` group (only that one) in a throwaway workspace and left with direct `workspace-access` and `databricks-sql-access` entitlements. Entitlements on the `users` and `admins` groups cannot be changed in an FEVM workspace, so they were set on the user. The probe confirmed `isAdmin: false`, groups `['users']`.
- It proves that the platform hides an endpoint the user lacks permission on from the listing and denies it (403) on both invocation paths, with the user's own token. The fixtures were external-model endpoints, which have no compute.
- It does **not** prove anything about `agent/*` endpoints: this workspace has none either, so the task string and the listing of real agent endpoints are still unverified. Nor does it prove the app-scoped OBO token behaves the same (the probe used the CLI token), anything about the SP, or how a non-admin's `CAN_QUERY` through a *group* grant behaves: the open endpoint's ACL could not be read as non-admin, and its reported level for B was `CAN_MANAGE` (creator), so the "open passes" half is weak. The "closed denied" half is solid.
- **Propagation lag:** right after the admin removal, `/Me` flipped between `['users']` and `['users','admins']` for a few minutes, and the first probe still passed the closed endpoint. Later runs were stable and correct. A test of this kind has to poll until `/Me` is stable before it counts.

## What this means for the design (section 6 of design-agents.md)
1. **Listing is filtered by the platform** for a non-admin: the closed endpoint is absent. The design can rely on the OBO listing, and keep "a 403 hides the card" as the second line of defence.
2. **`CAN_QUERY` is enforced with the user's token** on `/serving-endpoints/{name}/invocations` and `/serving-endpoints/responses`. D3 ("UC permissions, checked with the user's identity") holds for Model Serving endpoints.
3. **The agent `task` string is still unverified live.** The docs say agents on Model Serving are queried with `POST /serving-endpoints/responses` (`model` and `input`; legacy agents `/chat/completions` or `/{name}/invocations`) and do not state the `task`. The design's `agent/v1/responses` came from earlier docs research. Mark an endpoint as an agent by the task prefix `agent/` plus an admin allowlist fallback, and settle it with one real agent endpoint (Agent Bricks Knowledge Assistant or Supervisor) in the T-final live test.
4. **UC agent services:** none exist here, and there is no runtime invocation path. Keep the capability probe; ship the source as listing-only at most. None was created (creation needs `agent_service_type` and a UC connection, and the docs say it cannot be invoked).
5. **`/ai-gateway/*` needs the `ai-gateway` scope.** With the narrow scopes the probe's gateway paths returned 403, so those rows say nothing about routes. On the lojinha profile (default scopes) `/ai-gateway/openai/v1/responses` resolved models by name, and `/ai-gateway/agent-services/...` was "unmanaged".
6. **A2A with `databricks-obo`:** viable in shape (question 5). Still open: a second app with its own SP as the callee, and what scope the callee needs.
7. **Effective permissions:** works for catalogs with a user e-mail or SP application id as `principal`, not a group name. Whether the SP may call it was not tested.

## Not done, and why
- No real second person: replaced by one person without admin in a throwaway workspace (D105, D106).
- No SP observation: no SP credentials, no secret minted.
- No agent endpoint or agent service created (compute, and the connection).
- The app test ran in the first throwaway workspace as admin. It was not repeated in the second.
- The Q5 check on lojinha used the already deployed `ai-prism` app, read-only. Nothing was deployed there.

## Cleanup status
Both throwaway workspaces were deleted through the vending machine (no longer listed; their URLs answer 401). The app and the fixtures went with them. The local CLI profiles and `/tmp` scratch were removed. Lojinha admin settings were never touched.
