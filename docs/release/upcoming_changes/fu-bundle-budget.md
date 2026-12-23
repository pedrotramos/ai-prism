### Changed

- **Faster first load**: Settings and the Deck, Spreadsheet and Document studios are now loaded the first time they open instead of with the app, cutting the initial JavaScript from about 756 KB to about 619 KB gzip. Behavior is unchanged; a stale tab after a deploy shows the existing "reload" notice.
- **Bundle budget in CI**: `scripts/check-chart-chunks.mjs` now runs after the build, so growth of the initial entry past 690 KB gzip, or of a chart chunk past 250 KB, fails the pull request.

### Fixed

- **A stale tab no longer loses work when a lazy chunk is gone**: if Settings or a studio chunk 404s after a deploy, the "reload" notice appears and the rest of the app, including unsaved edits, stays in place instead of the whole app being replaced by the crash screen.
