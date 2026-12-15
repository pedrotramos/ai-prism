### Added

- **Scheduled tasks documentation** (`docs/schedules.md`, in English, Portuguese and Spanish): how the per-user bridge works, activation, what the app service principal can and cannot do (`CAN_MANAGE_RUN` only; never widen that access list), the cost per fire (about 0.0035 DBU, still to be re-measured), the 48-per-24-h ceiling and the admin envelope, offboarding, a cleanup snippet by tag, and troubleshooting for every bridge, dispatch and fire code. The threat model gains the new "app can start a user's bridge while they are away" edge and the rejected sandbox and `workspace.workspace` options; `docs/tags.md` lists the three bridge tags; `docs/onboarding-deployment.md` lists the prerequisites (serverless jobs and notebooks, users may create jobs, egress to `*.databricksapps.com`).

### Changed

- `databricks.yml` now passes `SCHEDULES_ACTIVATE_PATH` (`<bundle files>/bundle/schedules/activate`) to the app, so the activation dialog can show its link, and `app.yaml` documents `SCHEDULES_ENABLED` (off unless set to `'1'`). A test over both files keeps `workspace.workspace`, `jobs` and `all-apis` out of `user_api_scopes`.

### Deploy notes

- A bare `databricks bundle deploy` that skips the post-deploy configuration job leaves `bundle/schedules` deployer-only: activation is unavailable and the app has no access, which fails closed. Use `./deploy.sh` or `deploy.ps1`.
