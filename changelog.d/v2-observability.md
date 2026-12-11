### Added

- **Observability Center guide in the operations runbook (§6.22).** `docs/operations.md` (and its Portuguese and Spanish
  translations) now explains who can open the center and how, what each tab does (Activity with its audited per-user
  drill-down, Shares, Agent approvals with the pending badge and the agents-off behaviour, Audit), that admins see metadata
  only and never chat or artifact content (the one exception, the agent definition shown to approve a share request, is named), the required 1 to 500 character reason for a revoke or reject (audited, with a bell
  notification to the owner), and the hardening of the admin reads. It also says plainly that the schedules view (average cost
  per run, frequency, last access, admin pause) is not in 2.0.0 and comes in 2.x, and where schedules are managed today.

### Fixed

- **Every answer of the Observability Center's `observability` and `shares` admin routes now sends `Cache-Control: private, no-store`.**
  The header is set by a middleware mounted before authentication and the admin check, so the 401 and 403 refusals, an unknown
  path's 404, invalid input, a timeout and an internal error carry it, not only the successful answers.
