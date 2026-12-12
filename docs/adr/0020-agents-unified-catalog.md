# ADR 0020: One agent catalog, three sources, one tool kind

- **Status:** Accepted
- **Date:** 2026-12-10
- **Scope:** `server/agents/sources.ts`, `server/agents/studioSource.ts`, `server/agents/a2aSource.ts`,
  `server/agents/unitySource.ts`, `server/routes/agentCatalog.ts`, `shared/agents.ts`,
  `client/src/components/agentsHub/**`

## Context

2.0.0 adds three kinds of agent: agents built in Agent Studio, external agents over A2A and Model Serving agents
behind Unity Gateway. Offering them as three features (three screens, three tool kinds in the chat) makes people
learn where an agent comes from before they can use it, and makes the model's tool list grow with each source.

## Decision

**One catalog, one tool kind.** Every source implements `AgentSourceAdapter` (`list`, `resolve`, `invoke`) and
returns `AgentCard`s. An agent is addressed by an `AgentKey` (source plus id), the chat sees a single tool group
`agents` with one tool kind `agent`, and `GET /api/agent-catalog` merges the sources. A **source badge** (Studio, A2A,
Unity Gateway) is the only difference the interface shows. A source that fails or times out is reported by name and
does not hide the others. The global switch `agents_catalog_enabled` (only an explicit `false` turns it off) is checked
by the registry for every source.

## Consequences

- A new source is one adapter, with no change to the tab, the `@` mention or the tool group.
- Each source keeps its own access rule (Studio membership, the A2A catalog, `CAN_QUERY`); the catalog lists only what
  the caller may use.
- The model's tool list is one group however many agents exist.

## Rejected

- **A screen per source.** It puts the burden of knowing the source on the user.
- **One tool kind per source.** The tool list and the prompt grow with each source for no gain.

## Rollback

`agents_catalog_enabled` set to `false` turns the catalog off at once; the data is untouched.
