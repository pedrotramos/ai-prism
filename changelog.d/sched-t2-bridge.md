### Added

- **Scheduled tasks that run as the user: the activation pieces** (no screen yet; the routes answer 404 until `SCHEDULES_ENABLED=1`). A user turns scheduling on once by running a page the app opens for them: it writes `bridge.py` into their own `/Users/<me>/.ai-prism/`, creates one job that runs as them (no cron, one concurrent run, queue on, no retries, no emails, three tags) and lets the app service principal start it and do nothing else (`CAN_MANAGE_RUN`; `CAN_MANAGE` would let it swap the code). At a due slot the script exchanges its run credential for a token with exactly the app's live scopes (never `all-apis`), then calls the app; it accepts only a UUID, fires at most 48 times a day by its own run history and never prints a token (`bundle/schedules/`). `GET/POST/DELETE /api/schedules/bridge` register and check that job as the app (`server/routes/schedules.ts`, `server/scheduler/bridgeVerify.ts`): a schedule on the job, extra managers, a script outside the owner's folder, a different `run_as` or email notifications mark the bridge broken with a code. The app has no write verb on the job.
- **Bridge files in the bundle**: `databricks.yml` syncs `bundle/schedules/*`; `deploy.sh`, `deploy.ps1` and the installer write `bundle/schedules/_app.json` (the app name, a constant); `bundle/auto_config.py` gives the `users` group `CAN_RUN` on that folder and the app service principal nothing.

### Deploy notes

- The deploying user needs no new step: the folder grant is made by the post-deploy configuration job. If it prints a warning, a workspace admin gives the `users` group `CAN_RUN` on `<bundle files>/bundle/schedules`.
- Never add `workspace.workspace`, `jobs`, `sandbox` or `all-apis` to `user_api_scopes`: a test fails the build if they appear.
