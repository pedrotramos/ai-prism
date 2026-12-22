### Changed

- **One lifecycle plugin owns background workers and shutdown**: `server/lifecycle.ts` exports the `aiPrism()` AppKit plugin. Its `setup()` starts the agent scheduler, the scheduled-task engine (`SCHEDULES_ENABLED=1`) and the event hub, and its `shutdown()` (the only SIGTERM owner, replacing the `turnDrain` plugin) drains live turns, tells every `/api/events` stream `bye` and stops the schedulers inside AppKit's 10 s plugin budget. `buildApp()` no longer starts anything, so importing it has no side effects.
