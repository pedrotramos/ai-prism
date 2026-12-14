### Added

- **Scheduled tasks, data and engine layer** (no route or screen yet): migration `0054_schedules` creates `schedules`, `schedule_contents`, `schedule_runs`, `schedule_dispatches` and `schedule_bridges`, all with FORCE row-level security. The text a user typed lives only in `schedule_contents` (owner-only: no admin and no scheduler policy), and an admin can read and pause schedule metadata only. The engine (`server/scheduler/engine.ts`, behind `SCHEDULES_ENABLED=1`, not started by the server yet) keeps the next due slot and the admin switch in memory, so the database is read only at boot, at a due slot and on a user request: a quiet app no longer keeps Lakebase awake for scheduling. One owner's schedules due at the same minute share one dispatch (at most 5 runs), and each owner has a fixed 0 to 90 s jitter so 08:00 is not a herd (`server/db/schedules.ts`, `server/db/agentScheduler.ts`).

### Fixed

- **A scheduled run that finishes after its schedule was paused is still counted**: the run's counters and cost are added to the schedule whatever its status, and the scheduler can still never resume or edit a paused schedule (guard trigger in `0054_schedules`). A bookkeeping update that touches no row now fails the finish instead of passing silently (`server/db/agentScheduler.ts`).

### Deploy notes

- Migration `0054_schedules` is additive (five new tables, one trigger function); its down file drops them and any saved schedule with them. The RLS policy total goes from 228 to 246.
