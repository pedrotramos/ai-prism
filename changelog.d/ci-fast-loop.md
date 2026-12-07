### Changed

- **CI runs on PRs to `megabrain/ui-revamp` and is sharded.** The node suite and Playwright each run in 4 parallel shards
  (`node tests/run.mjs --shard i/n`, `playwright --shard=i/n`), with the Playwright browser cache, and a `CI gate` job is
  the single required check. Workers run focused tests locally; the gate is the CI run on the exact PR head
  ([docs/operations.md §5.4](docs/operations.md#54-fast-iteration-loop-the-ci-run-is-the-gate)).
