### Removed

- **Scheduled tasks: the old jobs-based path is retired.** Scheduled runs happen in the app with each owner's offline grant; there is no per-user job, notebook or activation page any more. Removed: `bundle/schedules/*` and its `sync.include`, the `_app.json` the deploy scripts wrote, the folder-ACL step of `bundle/auto_config.py`, the routes `GET/POST/DELETE /api/schedules/bridge` and `POST /api/schedules/fire`, the SP-side Jobs dispatcher and watchdog, and the admin list's `bridgeState` / `bridgeCode`.

### Changed

- `SCHEDULES_IDENTITY` is gone (the grant is the only identity). A leftover value is ignored and the server logs it once at boot; it never fails boot. The deploy without an integration, the "admin must configure" state and the grant path are unchanged.
- Migration 0061 drops `schedule_bridges` (its rows are lost by design; the Databricks jobs they pointed at are not touched, see the cleanup snippet in `docs/schedules.md`). The down migration recreates the table empty with its RLS and policies.
