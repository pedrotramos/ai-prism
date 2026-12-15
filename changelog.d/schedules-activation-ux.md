### Added

- **Scheduled tasks: the activation dialog.** Settings → Preferences has a "Scheduled tasks" row. Switching it on explains what will happen and opens a Databricks page in a new tab, where the user clicks "Run all" once; the app notices by itself (it checks every 5 s, for at most 5 min, only while the dialog is open) and shows "activated". The row also covers every state around it: disabled with "not set up by your administrator" when the feature or the admin switch is off, a banner when the authorization was removed or a configuration problem stops the tasks, and an "unstable" banner when runs keep failing. Copy in pt, en and es never says "job", "notebook" or "workflow" (a test checks the catalogs).
- `GET /api/schedules/bridge` also returns `capability` (`ok`, `feature_off`, `admin_off`), `degraded` and `activateUrl`. With the feature flag off it now answers 200 with `capability: "feature_off"` instead of 404 (the other verbs still answer 404 `schedules_disabled`).

### Deploy notes

- `SCHEDULES_ACTIVATE_PATH` (workspace path of `bundle/schedules/activate`, e.g. `${workspace.file_path}/schedules/activate` without `.ipynb`) is read by the app to build the activation link. Without it the dialog shows "ask your administrator" and no link. The deploy wrappers do not write it yet. The link format is not verified live.
