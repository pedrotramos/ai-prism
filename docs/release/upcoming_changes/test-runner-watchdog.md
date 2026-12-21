### Changed

- **Test runner timeout scales with the shard count**: `node tests/run.mjs` now allows 60 minutes for a full local run (the suite takes more than 30 on a busy machine, which the old flat 15 minutes killed as a false "hang") and `60 / n` minutes, never under 15, for `--shard i/n`, so CI's 4 shards keep 15. `TEST_RUN_TIMEOUT_MS` still overrides it and is now documented in `CONTRIBUTING.md`.
- **Faster unit suite**: the `csvStream` memory test streams 24 MB instead of 300 MB (it asserts bytes in flight, not wall time), and the `tsc` case in `shared/typescript.test.js` is removed because the CI `typecheck` job already runs it.
