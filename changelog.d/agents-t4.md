### Added

- **Agent Studio routes, approval queue for broad shares and notification bell (agents, T4).** New routes
  `/api/studio-agents/*` (create, edit, versions, publish, duplicate, members, share requests with the workspace or the
  account), `/api/studio-agent-runs/*` and SSE execution (`run.start`, `step.start`, `step.end`, `token`, `awaiting_approval`,
  `run.end`), with approval and cancellation only by the executor themself. The approval queue lives at
  `/api/admin/agent-share-requests/*` (approve with the reviewed hash, reject and revoke with a reason, audited; the owner does not approve their
  own request) and notifications at `/api/notifications`. Anyone without access to an agent gets the same 404 as for an id that does not
  exist. Each run uses the identity and token of whoever runs it, a monotonic clock and the time ceiling from the settings; the
  spend enters the meter as `studio_agent`. The end-of-run notices (`approval_timeout`, `approval_cap`,
  `run_deadline`, among others) are emitted in Portuguese, English and Spanish. The `agent_studio_enabled` and
  `agent_broad_share_enabled` switches turn the routes off (404 `agents_disabled`).
