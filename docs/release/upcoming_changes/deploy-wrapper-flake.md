### Fixed

- **Deploy wrapper poll tests no longer flake under load**: `tests/deployWrappers.test.mjs` measured wall-clock time for the deployment poll loop (default 5 s interval, zero-interval clamp, wait deadline), so it failed on a busy machine. `deploy.ps1` now sleeps through a small `Invoke-DeploySleep` helper that, only when `AI_PRISM_TEST_SLEEP_LOG` is set, records the requested seconds instead of sleeping (real runs still call `Start-Sleep`). Both `deploy.sh` and `deploy.ps1` tests now assert the recorded sleep counts rather than elapsed time, with a single 60 s hang guard.
