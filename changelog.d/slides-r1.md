### Added

- **Server-side slide rendering host** (`server/slideRender/`): a headless Chromium, started only on first use, that renders a slide offline (every request aborted, `default-src 'none'` policy, service workers blocked) and returns the slide checker's report and, if requested, the PNG. At most 2 pages at a time, queue of 16 with immediate refusal at the 19th job, 10 s per job, shutdown after 5 min idle, restart after a crash with backoff and a circuit breaker (3 crashes in 5 min turn it off for 10 min). The child process receives no secrets (only `PATH`, `HOME`, `TMPDIR`, `LANG`, `LD_LIBRARY_PATH` and the font path) and the Chromium sandbox stays on. If the browser does not start, `available()` is false and callers get a clear error, without bringing anything down. No turn uses it yet.

### Deploy notes

- New runtime dependencies: `playwright-core` 1.65.0 and `@sparticuz/chromium` (x86_64; about 190 MB unpacked into `/tmp` on first use, only when review is on). The host sets `AWS_EXECUTION_ENV` itself to unpack the libraries that Apps does not have.
- New variable `DECK_VISUAL_REVIEW` in the `env` of `app.yaml` (`full` by default in `app.yaml`, from slides-t9; `check` or `off` to change it; unset in the server code means `off`). With `off` nothing is started. See `docs/operations.md` §6.21 (en, pt-BR, es).
