# ADR 0022: Agent runs act as the invoker

- **Status:** Accepted
- **Date:** 2026-12-10
- **Scope:** `server/agentFlow/**`, `server/routes/studioAgents.ts`, `server/agents/**`

## Context

A shared agent carries its owner's design, not their data access. If a run used the owner's identity, sharing an agent
would silently share everything the owner can read, and a recipient could reach data they have no grant on.

## Decision

**Runs that use a per-user credential act as the invoker.** This covers Studio agents, Unity Gateway agents and A2A
agents on `databricks-obo` or `oauth2-user`: models, tools, MCP calls and the remote call use the invoker's token and
e-mail. Sharing never shares data access. A tool that sends data outside the workspace needs an **approval** from the
invoker (an approval node, or a per-send prompt that shows what would be sent). **Depth is 1**: inside a run, no `agent`
tool is offered, so an agent cannot call another and launder an identity through it. The runner refuses a graph that
lists one.

**Two exceptions, both explicit.**
- **A2A `app-credential`** runs as the app (`runsAs: 'app'`): the call carries a secret the app's service principal read
  from Unity Catalog, never the invoker's token. An admin opts in per agent and the catalog shows the chip **Runs as the
  app**, because the remote agent loses per-user authorization (ADR-0023).
- **Scheduled agents** run unattended as the app's service principal, because nobody is signed in (ADR-0018).

## Consequences

- Two people running the same version can get different answers, because they see different data. That is intended.
- An `app-credential` agent is the one place a share can reach more than the invoker could: the remote side sees the app,
  not the person. That is why it is opt-in per agent and labelled.
- The admin who approves a broad share reads the definition and the connectors it can send to; they approve a design,
  not a grant of data.

## Rejected

- **Owner-identity runs.** They turn a share into a data grant.

## Rollback

None needed; per-user runs have no identity switch. The Studio can be turned off with `agent_studio_enabled`, and an
`app-credential` agent can be turned off in **Settings → Tools → A2A agents**.
