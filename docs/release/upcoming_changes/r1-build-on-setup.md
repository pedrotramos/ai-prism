### Changed

- **The build happens at setup, not in the repository**: `client/dist` and `server-dist` are no longer committed (they are in `.gitignore`, and the CI drift job and `tests/ci/dist-drift-mode.sh` are gone). `./deploy.sh` and `.\deploy.ps1` always run `npm ci --include=dev` and `npm run bundle` before `bundle deploy`, and stop right away without Node 22 or newer. `databricks.yml` has a `sync.include` for both folders, because `bundle deploy` skips gitignored files otherwise. CI still runs `npm run bundle` on every PR.
- **One setup path**: the new [docs/setup.md](../../setup.md) (also in pt-BR and es) goes from a clean clone to a running app: prerequisites, `databricks auth login`, Lakebase Autoscaling (the default), catalog and schema, `./deploy.sh`, grants, first admin, audit hash key, a verification checklist and the known errors. The three READMEs and the onboarding guide point to it.

### Removed

- **Breaking: the notebook installer is retired.** `Install AI Prism.py` and `scripts/build-installer-notebook.py` are deleted. Anyone who installed through the notebook follows [docs/setup.md](../../setup.md) from a terminal instead.
- **Breaking: `--skip-build` / `-SkipBuild` and `AI_PRISM_SKIP_BUILD` are gone.** The build always runs. `--skip-smoke` / `-SkipSmoke` and `AI_PRISM_SKIP_SMOKE` stay.

### Deploy notes

- Upgrading an existing clone: `git pull`, then `./deploy.sh <PROFILE>`. The script now needs Node 22 and network access to the npm registry on the machine that runs it. A machine without Node can no longer deploy a prebuilt zip; build on a machine with Node.
