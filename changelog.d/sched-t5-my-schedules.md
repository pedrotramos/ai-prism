### Added

- **"Meus agendamentos" (`#/schedules`): the user's own scheduled tasks** (shown only with `SCHEDULES_ENABLED=1`; otherwise the page says the administrator has not set them up). Each task shows its cadence in words, the next run, the last run's status and its state, with pause, resume, edit (name, instructions and cadence: hourly is the lowest frequency and the user's active tasks together cannot pass 48 runs a day), delete and "Executar agora" (one pending run per task: a second click answers `409 run_pending`). A run history opens each run's chat, and an unread dot marks runs the user has not opened, on the page, on the run and on the chat's row in the sidebar, until the chat is opened. An administrator's pause is shown read-only: edit and resume answer `403 admin_paused`. The activation state from the settings row (activation dialog, broken and unstable notices) is reused. The owner routes (`GET /api/schedules`, `PATCH`/`DELETE /api/schedules/:id`, `POST /api/schedules/:id/pause|resume|run`, `GET /api/schedules/:id/runs`, `GET /api/schedules/unread`, `POST /api/schedules/opened`) are scoped to the signed-in owner on every query, and another user's id answers 404.

### Changed

- **The scheduled agents page moved to `#/agents/schedules`** (its sidebar entry keeps the name "Scheduled agents"); `#/schedules` is now "Meus agendamentos".
- `GET /api/schedules/bridge` reports `degraded` from the watchdog's in-memory streak (3 or more consecutive bridge run failures within 24 hours) instead of a constant `false`.

### Fixed

- Scheduled tasks: the 48-runs-a-day cap on edit and resume is now counted and written under one per-owner lock, so two concurrent edits or resumes can no longer pass it together. Deleting a task expires a dispatch that has no live run left, and a dispatch only moves to `dispatched` while it still has one. "Executar agora" answers `409 schedules_off` while the administrator's global switch is off. The docs for scheduled agents point to `#/agents/schedules`.
