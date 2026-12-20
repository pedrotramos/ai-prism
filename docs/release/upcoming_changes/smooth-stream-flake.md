### Fixed

- **Flaky smooth-stream e2e**: the "bursty feed grows on most frames" spec in `client/e2e/smooth-stream.spec.mjs` now runs on Playwright's fake clock, so the per-frame growth it asserts no longer depends on CPU load. Test-only change; the pacer (`client/src/lib/streamPacer.ts`) is untouched.
