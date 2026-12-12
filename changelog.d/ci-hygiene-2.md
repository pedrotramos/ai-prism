### Fixed

- **Three flaky CI tests and the hang detector's path on macOS.** `keepLease` gained `stop.drained()` (and `settle` now
  resolves when the in-flight renewal finishes), which makes the "no renewal after
  settle" test deterministic; the E2E test
  of the reasoning card waits for the layout to settle before clicking and confirms the effect of each click;
  `hangCandidates` compares resolved paths (`/tmp` and `/private/tmp`), preserving the diagnostic's ambiguity.
