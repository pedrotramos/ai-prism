### Added

- **Chat turns keep running when the tab is reloaded or closed, and the answer is saved.** The three
  paths (`/api/chat`, continue and regenerate) now run in a server-side `TurnRunner`, separate from
  the HTTP request: closing the tab only detaches the client, it never cancels the model call. Each
  event gets a number (the SSE `id:`; the first frame is `run`), is written in batches (every
  250 ms) and can be resumed with `GET /api/turns/:id/events` (`Last-Event-ID` or `?after=`);
  `GET /api/sessions/:id/turn` says whether there is an active turn. **Stop**
  (`POST /api/turns/:id/cancel`) keeps the partial text with a notice; the 10-minute ceiling
  (`TURN_MAX_MS`) and server shutdown do the same. One turn per chat across all instances (409
  `turn_in_flight`, code `turn_busy`) and at most `TURN_MAX_ACTIVE_PER_USER` (3) per user (429
  `turn_limit`). `TURN_RUNNER=0` restores the previous behavior, with no schema change. Each event's
  `id:` goes in the same block as its `data:` (a native `EventSource` sees `lastEventId` and re-sends
  `Last-Event-ID`); the per-user limit is counted and inserted atomically; if the run storage is
  unavailable the turn is refused with 503 `turn_storage_unavailable` (it never runs untracked); a
  gateway 401 on a user turn is recorded as `token_expired`.

### Changed

- **Hourly maintenance no longer has a timer: the database can suspend.** The retention sweeps, the
  temporary-chat sweeps, the share sweeps and the new turns sweep now start on the first
  authenticated request after an hour, in the background and never on the request path; with no
  requests, no database query. A stored timestamp (`maintenance_last_sweep_at`) and an advisory lock
  make N instances start a single round. An expired share is already unreadable on read, so the late
  cleanup is safe. Migration 0040 gives the maintenance identity the policies for the turns sweep.
  Operations docs updated in EN, pt-BR and es.

### Fixed

- **A turn the server lost midway no longer stays "em andamento" forever.** A run whose lease expired
  becomes `interrupted` the next time someone looks at the chat (or in the maintenance round), the
  events of a finished run disappear after 1 h and the runs after 30 days.
