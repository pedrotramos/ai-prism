### Added

- **Realtime events for open tabs**: when a scheduled task run, a scheduled agent run or a backgrounded chat turn finishes, every open and visible tab of that user
  shows the unread dot, refreshes the chat list and raises a toast, with no reload. The stream is `GET /api/events` (SSE); events carry ids and statuses only.
  It resumes with `Last-Event-ID`, so a reconnect, a deploy or a change of instance loses nothing (ADR-0032, operations §6.23).
- **Ready for horizontal scaling**: each instance with connected tabs polls one small query every `EVENTS_POLL_MS` (default 3000 ms), so an event produced on one
  instance reaches a tab on another. With nobody connected the database is never touched.
- **Migration 0062_user_events**: tables `user_events` and `user_event_heads` (row-level security, owner rows) and the function `aip_user_event_heads`. Additive;
  `0062_user_events.down.sql` drops them.

### Changed

- **Operator note**: new settings `EVENTS_PUSH` (default on; `0` removes the route and stops writing events), `EVENTS_POLL_MS` (default `3000`; `0` = single instance; with
  horizontal scaling leave the default), `EVENTS_MAX_CONN` (default `2000`) and `RATE_LIMIT_EVENTS_PER_MIN` (default `30`). The lazy maintenance round now runs a fifth sweep
  that keeps 7 days and the newest 500 events per user.

### Security

- `GET /api/events` is behind the proxy identity; the e-mail is never read from the query. The new tables have row-level security (FORCE); the heads function returns
  `(e-mail, seq)` only, for the e-mails asked. Logs carry the user hash, never an e-mail.
