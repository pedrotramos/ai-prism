### Changed

- **Rollback listener with headroom under the Apps 10 MB limit.** `legacy.cjs` (the `APPKIT_BOOT=0` path) had
  1.4 KB of headroom under the 9.5 MB gate; now `pdf-parse` and `xlsx` go to `legacy-vendor-*.cjs` next to it
  (legacy.cjs 9.53 MB → 4.14 MB). Same code, same gate, no new dependency; the boot test requires at least 2 MB
  of headroom.
