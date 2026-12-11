### Changed

- **E2E job finishes in CI**: Playwright runs with 4 workers (`E2E_WORKERS` overrides; 1 goes back to serial mode) instead of 1. The full suite drops from about 25 min (the job timeout) to about 8 min, with the same 675 tests and the same baseline.
