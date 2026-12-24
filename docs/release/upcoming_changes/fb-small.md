### Added

- **Claude Opus 5.6 and Sonnet 5.6**: the catalog now leads with `databricks-claude-sonnet-5-6` and `databricks-claude-opus-5-6`. They are listed only where the workspace serves them (the live serving-endpoint list must positively contain them; an empty or failed list hides them). Elsewhere Sonnet 5.5 stays the default for new chats. Prices and reasoning flags are carried over from 5.5 until probed live.
- **Paged lists**: the schedule run history shows 10 runs per page (`GET /api/schedules/:id/runs?limit&offset`, now also returning `total`), and the admin audit log shows 50 records per page, both with one shared Previous/Next pager in English, Portuguese and Spanish.

### Changed

- **Smart routing**: the "Beta" badge on the "On" option is gone.
