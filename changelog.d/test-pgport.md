### Changed

- **Database tests require an explicit `PGPORT` instead of assuming port 55432.** About 70 test
  files had `env.PGPORT ||= '55432'`, the port of the local development Postgres (`npm run local:up`), so
  running the suite without the right environment connected to that database by mistake. Now all of them call
  `requirePgPort(env)` (`tests/helpers/requirePgPort.mjs`), which throws "PGPORT is not set…" when the variable
  is missing, and `node tests/run.mjs` fails before starting any file. A test scans the test code and
  fails if any file goes back to assuming the port. Anyone using the local database must export `PGPORT=55432` (CONTRIBUTING
  in en, pt-BR and es updated); CI already publishes the service on that port and now declares it in the test step.
  Tests only: the app and `scripts/local-postgres.sh` do not change.
