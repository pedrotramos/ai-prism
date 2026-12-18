# ADR 0021: Studio agents are versioned graphs, shared by role

- **Status:** Accepted
- **Date:** 2026-12-10
- **Scope:** migrations `0043_studio_agents` and `0044_agent_sharing`, `shared/agentGraph.ts`,
  `server/routes/studioAgents.ts`, `server/routes/adminAgentShares.ts`, `server/db/studioAgents*.ts`,
  `server/db/agentSharing.ts`

## Context

People build agents as graphs (trigger, model, tools, approval, output) and share them. A shared agent that someone
edits while others run it is a moving target, and sharing it with everyone at once puts a person's definition in front
of the whole organization. ADR-0017 already covers an admin approving a scheduled agent by the hash of its definition;
that model is tied to unattended runs and to the `agents` table, so it is not reused here.

## Decision

**Every save is an immutable version** (`studio_agent_versions`), written by compare-and-set on the version the client
holds. Saving what the latest version already is makes no new one. **Publishing** pins an existing version; it never
creates one. Recipients run the published version, owners and editors can run any saved version.

**Members hold a role.** `editor` (edits, saves, publishes) and `user` (runs the published version), for people and
groups, effective at once, validated in the workspace with the owner's token. Only the owner changes the list.

**Workspace and account shares are requests, approved by version hash.** `agent_share_requests` holds the request; an
admin approves a specific version hash and the database compares it again (`aip_admin_decide_agent_share`), so an
approval can never cover a version the admin did not read. **The owner cannot approve their own request**, so a
deployment needs a second admin. The decision, its audit row and the owner's notification are written in one call. The
owner can withdraw a pending request or unshare an approved one. `agent_broad_share_enabled` set to `false` turns the
queue off.

ADR-0017 and ADR-0018 are **not superseded**: scheduled agents keep their own approval and runner and moved to
`#/agents/schedules`.

## Consequences

- A share is a pointer to a frozen definition; editing never changes what others run.
- A broad share is reviewable, withdrawable and revocable, and reading it does not execute anything.

## Rejected

- **Extending the scheduled `agents` table.** Its approval trigger (a definition edit voids the approval) contradicts
  versions that are kept side by side.
- **Reusing `shares`.** It is coupled to chats and artifacts.
- **Allowing self-approval for a sole admin.** It would make the approval meaningless; a second admin is required.

## Rollback

`agent_studio_enabled` or `agent_broad_share_enabled` set to `false`, which keeps every row.
