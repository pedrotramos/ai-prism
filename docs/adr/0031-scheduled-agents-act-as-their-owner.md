# ADR 0031: Scheduled agents act as their owner through the offline grant

- **Status:** Accepted
- **Date:** 2026-12-20
- **Supersedes:** ADR-0018 (the SP identity of unattended agent runs; its leaderless claim and per-run lease stay in force)
- **Scope:** `server/domains/schedules/run.ts`, `server/turn.ts` (`runTurnHeadless`), `server/db/agentScheduler.ts`,
  migration `0065_agent_run_identity`, `client/src/components/agents/AgentDrawer.tsx`

## Context

ADR-0018 ran unattended agents on the app's service principal, because nobody is signed in. ADR-0022 listed that as the
second exception to "a run acts as the invoker". It is a confused-deputy hole: an owner could schedule an agent that
reads, through the service principal, data the owner cannot read themselves. ADR-0026 has since shipped the offline grant
(a per-user refresh token with an exact scope allowlist) for scheduled tasks, so a person can already be acted for while
offline.

## Decision

`executeAgentRun` runs under `withRunIdentity({ runAs: 'user' })` and gets its token from `OfflineGrant.mint(ownerEmail)`.
The model gateway, tools, MCP calls and Genie all use that token. It is minted again once when it would not outlive the
run (the rule of `fireRuns.ts`).

- Database bookkeeping is unchanged: claim, lease and finish use the scheduler identity (`app.scheduler`) and RLS stays
  as it is. Only the data plane changes.
- A permanent grant failure fails the run with `grant_required` (the GrantCode is kept in the audit row) and switches the
  agent off, as a schedule is paused with `paused_system`. A transient one (`grant_unavailable`) counts toward the failure
  threshold and the next slot retries. A held integration (`grant_held`) is neutral.
- **There is no fallback to the service principal and no identity rollback switch.** The kill switch stays `AGENTS_ENABLED`.
- The grant keep-alive also visits the owners of enabled approved agents.
- `agent_runs.run_as` (`'user'` or `'app_sp'`) records the identity; runs from before the migration are `app_sp`.
- `runTurnHeadless` accepts only the `user` identity. The headless turn still offers exactly the agent's admitted tool
  refs (no adopted connections, no MCP Apps views).

## Consequences

- A scheduled agent can no longer read data its owner cannot. An agent that relied on service-principal-only access now
  fails with a clear code. This is the one behaviour change of the release for agents.
- An owner who never authorized (My schedules) has agents that fail with `grant_required` until they do.
- ADR-0022's second exception is removed; only A2A `app-credential` remains.

## Rejected

- **Keep the service principal and strip the data tools** (Genie, UC functions, SQL, vector search): it guts the feature
  and the model and MCP calls would still run as the service principal.
- **Merge the agent scheduler into the schedule engine now** (a schedule whose target is an agent): the right end state,
  but large; left for after 2.1.0.
