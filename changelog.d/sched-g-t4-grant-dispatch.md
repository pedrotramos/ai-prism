### Changed

- **A due scheduled task now runs in the app, as the user, with the user's own offline grant** (`SCHEDULES_IDENTITY=grant`, the default; `bridge` keeps the previous job-based path until it is retired): at a claimed slot the engine mints the owner's short-lived token (`server/scheduler/grantDispatch.ts`), claims and fires the runs in one owner-side transaction and runs each as its own chat through the same turn path as a live one, with the same model, tools and context. Nothing runs as the app's service principal. If the admin's switch is off, nothing is minted. If the grant cannot be used (expired, revoked, user inactive, app access lost, ...) the run fails with that code and the owner's schedules pause with it as the visible reason; only an unavailable token endpoint or a lost refresh lock is retried, and that never pauses anything. While the integration is not configured the engine claims nothing at all. A batch whose token would expire before the next turn can end gets one fresh token instead of failing the rest.
- "Executar agora" no longer needs a bridge when the grant path is on.

### Deploy notes

- No migration and no new required variable. `SCHEDULES_IDENTITY=bridge` restores the job-based dispatch.
