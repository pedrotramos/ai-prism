### Fixed

- **The `keepLease` test is no longer flaky in CI.** `server/artifactLease.test.ts` waited 400 ms of
  real clock for a renewal that makes one database round trip, and a renewal still in flight at `stop()` could write
  after the test's reset; under load, 3 of 50 runs failed. The interval is now a simulated clock
  (one `tick` fires exactly one renewal), renewals are counted and awaited, and the R8 test also
  counts ticks instead of sleeping. Only the test changed: `keepLease` had no defect.
