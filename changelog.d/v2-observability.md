### Added

- **Observability Center guide in the operations runbook (§6.22).** `docs/operations.md` (and its Portuguese and Spanish
  translations) now explains who can open the center and how, what each tab does (Activity with its audited per-user
  drill-down, Shares, Agent approvals with the pending badge and the agents-off behaviour, Audit), that admins see metadata
  only and never chat or artifact content (the one exception, the agent definition shown to approve a share request, is named), the required 1 to 500 character reason for a revoke or reject (audited, with a bell
  notification to the owner), and the hardening of the admin reads. It also says plainly that the schedules view (average cost
  per run, frequency, last access, admin pause) is not in 2.0.0 and comes in 2.x, and where schedules are managed today.

### Fixed

- **The Observability Center's activity and meta routes now send `Cache-Control: private, no-store` on errors too.** An invalid
  period, an invalid user, a timeout or an internal error used to answer without it, so only successful answers were uncacheable.
