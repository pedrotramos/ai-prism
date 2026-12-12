### Added

- **Unshare an approved Studio agent**: the creator ends on their own the broad sharing
  (workspace or account) that an admin approved, with `DELETE /api/studio-agents/:id/broad-share-requests/:rid`
  (before, it answered 409 `not_pending`). The request goes to `withdrawn`, access ends immediately,
  the `agent.share.unshare` audit is written by the database in the same transaction and nobody is notified.
  Rejected, withdrawn or revoked requests are still 409.
- **Per-step timings stored in the run**: `studio_agent_runs.steps` now stores `activeMs`
  and `waitMs` for each step (non-negative integers), in addition to `node`, `status`, `ms` and `code`.

### Changed

- The logs of `server/routes/studioAgents.ts` record only the error's code (or class) and the ids
  of the agent, the run and the request, never the exception text.

### Deploy notes

- Migration `0049_agent_share_owner_unshare`: function `aip_owner_unshare_agent_share(bigint)`
  (SECURITY DEFINER), the guard and the audit trigger of `agent_share_requests` accept
  `approved -> withdrawn`, the audit policy admits `agent.share.unshare` and
  `aip_run_steps_ok` accepts `activeMs`/`waitMs`. Idempotent, with `.down.sql`.
