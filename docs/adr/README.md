# Architecture Decision Records

The architecture decisions of AI Prism. Each ADR has the context, the decision, the
consequences and the rollback. Numbers are sequential and are never reused; an accepted ADR is
not rewritten, it is superseded by a new one. Numbers 0002 to 0005 and 0009 to 0012 have no ADR file; they are not
reserved and no ADR will be backfilled under them.

| ADR | Title | Status | Date | Scope |
|---|---|---|---|---|
| [0001](./0001-appkit.md) | Databricks AppKit as the default boot, adopted incrementally | Accepted | 2026-11-18 | Server bootstrap, packaging, Lakebase, telemetry, AppKit plugins |
| [0006](./0006-typescript.md) | TypeScript by ownership, strict for `.ts` only | Accepted | 2026-11-17 | `tsconfig.json`, `shared/**`, the rule for later conversions |
| [0007](./0007-web-search-backend.md) | Web search backend, MCP-first | Accepted | 2026-11-18 | `server/domains/web/webSearch/**`, `web_search` / `web_fetch` |
| [0008](./0008-fixed-cost-ledger-rows.md) | Fixed-cost usage ledger rows | Accepted | 2026-11-18 | `server/usage.ts`, `usage_ledger` |
| [0013](./0013-project-context.md) | Project context through the turn context-provider registry, inline under a token budget | Accepted | 2026-11-20 | `server/domains/projects/projectContext.ts`, `server/db/projects.ts`, migration `0009_project_context` |
| [0014](./0014-message-authorship.md) | Message authorship stamped by the database | Accepted | 2026-11-20 | Migration `0009_project_context` (`chat_messages.sent_by`), `server/db.ts` |
| [0015](./0015-admin-ledger-read.md) | Admin aggregate read of the usage ledger through a flag-keyed SELECT policy | Accepted | 2026-11-19 | Migration `0010_admin_usage_read`, `server/db/adminUsage.ts`, `server/domains/costs/routes/adminUsage.ts` |
| [0016](./0016-project-membership-set.md) | Project membership as a per-statement set | Accepted | 2026-11-20 | Migration `0008_project_member_set`, the `aipj_*` policies, `server/ownerScopedWrites.ts`, `server/db/projects.ts` |
| [0017](./0017-agent-definitions-approval.md) | Agent definitions with database-enforced admin approval | Accepted | 2026-11-21 | Migration `0015_agents`, `server/agents/**`, `server/db/agents.ts`, `server/db/rls.ts` |
| [0018](./0018-unattended-agent-runs.md) | Unattended agent runs: SP identity, leaderless claim with per-run leases | Superseded by 0031 | 2026-11-22 | `server/scheduler/**`, `server/db/agentScheduler.ts`, `server/index.ts` |
| [0019](./0019-mcp-apps-host.md) | MCP Apps host: an opaque-origin View route with a header CSP; ext-apps pinned at 1.7.5 | Accepted | 2026-11-22 | Migration `0016_tool_call_ui_resource`, `server/domains/mcp/mcpApps.ts`, `server/domains/mcp/routes/mcpApps.ts`, `client/src/lib/mcpAppHost.ts`, `@modelcontextprotocol/ext-apps` |
| [0020](./0020-agents-unified-catalog.md) | One agent catalog, three sources, one tool kind | Accepted | 2026-12-10 | `server/agents/**`, `server/routes/agentCatalog.ts`, `shared/agents.ts`, `client/src/components/agentsHub/**` |
| [0021](./0021-agent-studio-versioned-graphs-shared-by-role.md) | Studio agents are versioned graphs, shared by role | Accepted | 2026-12-10 | Migrations `0043_studio_agents`, `0044_agent_sharing`, `shared/agentGraph.ts`, `server/routes/studioAgents.ts`, `server/routes/adminAgentShares.ts` |
| [0022](./0022-agent-runs-act-as-the-invoker.md) | Agent runs act as the invoker | Accepted | 2026-12-10 | `server/agentFlow/**`, `server/routes/studioAgents.ts` |
| [0023](./0023-a2a-credential-strategies.md) | A2A credential strategies, UC Secrets and OAuth refresh rules | Accepted | 2026-12-10 | `server/a2a*.ts`, `server/routes/a2aOauth.ts`, `server/routes/adminAgentCatalog.ts`, migrations `0045_agent_catalog`, `0052_a2a_oauth_state_ledger` |
| [0024](./0024-unity-gateway-agents.md) | Unity Gateway agents: Model Serving OBO, agent services behind a probe | Accepted | 2026-12-10 | `server/agents/unitySource.ts` |
| [0025](./0025-agent-run-clock.md) | One run clock for Studio agents: active and waiting time | Accepted | 2026-12-10 | `server/agentFlow/runClock.ts`, `server/agentFlow/runner.ts` |
| [0026](./0026-offline-grant-for-schedules.md) | Offline schedules use a per-user refresh token, with an exact scope allowlist | Accepted | 2026-12-16 | `shared/schedulesOauth.ts`, `server/scheduler/offlineGrant.ts`, `server/routes/schedulesGrant.ts`, `scripts/schedules-oauth.sh` |
| [0027](./0027-public-client-and-uc-key-ring.md) | A public OAuth client, and a token key ring rotated by the app (Unity Catalog secrets by default) | Accepted | 2026-12-16 | `server/tokenKeyStore.ts`, `server/domains/skills/ucSecrets.ts`, `server/scheduler/keyRotation.ts` |
| [0031](./0031-scheduled-agents-act-as-their-owner.md) | Scheduled agents act as their owner through the offline grant | Accepted | 2026-12-20 | Migration `0065_agent_run_identity`, `server/domains/schedules/run.ts`, `server/turn.ts` |
| [0032](./0032-per-user-push-event-log.md) | Per-user push is a durable event log plus per-instance polling | Accepted | 2026-12-20 | `server/db/userEvents.ts`, `server/domains/events/`, `server/migrations/0062_user_events.up.sql`, `client/src/lib/userEvents.ts` |

Status values: **Proposed** (under review), **Accepted** (in force), **Superseded** (replaced by
a later ADR, named in the file). To add one, copy the structure of the latest ADR and use the
next free number.
