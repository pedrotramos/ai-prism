### Fixed

- **A first deploy now sets up scheduled runs in one pass**: the one-time account step of `./deploy.sh --account-profile …` (and `deploy.ps1 -AccountProfile …`) runs after the auto-config, which creates the schema, so the UC grant to the app no longer fails on a fresh workspace and no second `--schedules-oauth-only` run is needed. The grant now targets the schema the app reads its token keys from (`TOOLS_SCHEMA`, or `SCHEDULES_KEY_SCHEMA` / `SCHEDULES_KEY_CATALOG` when set in `app.yaml`): `default`, not `ai_prism`. The script defaults changed to match.
