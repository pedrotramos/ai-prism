# ADR 0022: Agent runs act as the invoker

- **Status:** Accepted
- **Date:** 2026-12-10
- **Scope:** `server/agentFlow/**`, `server/routes/studioAgents.ts`, `server/agents/**`

## Context

A shared agent carries its owner's design, not their data access. If a run used the owner's identity, sharing an agent
would silently share everything the owner can read, and a recipient could reach data they have no grant on.

## Decision

**Every run uses the invoker's token and e-mail.** Models, tools and MCP calls in a run are the invoker's. Sharing never
shares data access. A tool that sends data outside the workspace needs an **approval** from the invoker (an approval
node, or a per-send prompt that shows what would be sent). **Depth is 1**: inside a run, no `agent` tool is offered, so
an agent cannot call another and launder an identity through it. The runner refuses a graph that lists one.

This is different from scheduled agents (ADR-0018), which run unattended as the service principal because nobody is
signed in.

## Consequences

- Two people running the same version can get different answers, because they see different data. That is intended.
- The admin who approves a broad share reads the definition and the connectors it can send to; they approve a design,
  not a grant of data.

## Rejected

- **Owner-identity runs.** They turn a share into a data grant.

## Rollback

None needed; the rule is the absence of an identity switch. The Studio can be turned off with `agent_studio_enabled`.
