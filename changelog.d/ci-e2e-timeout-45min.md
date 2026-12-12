### Changed

- **CI: more time headroom for the E2E job**: the `e2e` job limit (`.github/workflows/ci.yml`) went from 25 to 45 minutes, because the suite (about 777 tests) was already taking 23-24 minutes and each 2.0 wave adds specs. The "Upload report" step now tolerates cancelled or timed-out runs (`continue-on-error`), so a timeout shows up as a timeout and not as an artifact error.
