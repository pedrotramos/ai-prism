### Fixed

- **Flaky browser test in CI** (`client/src/styles/tokens.browser.test.js`): it failed in
  about 3 of 4 runs with `ENOTEMPTY: directory not empty, rmdir '<profile>/Default'`, because
  the temporary Chrome profile was deleted while Chrome's helper processes (which
  outlive the main process) were still writing to it. Cleanup now waits for the process's `close`
  (all helpers terminated), with a time limit and a SIGKILL fallback, removes the temporary
  directories with retries and only warns, without failing the test, if the removal fails
  (`tests/helpers/browserProcess.mjs`, tested by `tests/browserProcess.test.mjs`). What the test
  verifies did not change.
