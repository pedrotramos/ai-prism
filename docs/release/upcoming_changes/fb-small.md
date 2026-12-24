### Added

- **Claude Opus 5.6 and Sonnet 5.6**: the catalog now leads with `databricks-claude-sonnet-5-6` (default for new chats) and `databricks-claude-opus-5-6`. Sonnet 5.5 and Opus 5.5 stay selectable (and stay enabled where they already were) but are no longer on by default for new installs. Prices and reasoning flags are carried over from 5.5 until probed live.
- **Paged lists**: the schedule run history shows 10 runs per page (`GET /api/schedules/:id/runs?limit&offset`, now also returning `total`), and the admin audit log shows 50 records per page, both with one shared Previous/Next pager in English, Portuguese and Spanish.

### Changed

- **Smart routing**: the "Beta" badge on the "On" option is gone.
