### Fixed

- **Flaky offline-grant test**: the test OIDC server took a request's scripted outcome after its delay, so a request abandoned by an aborted holder could consume the next test's queued outcome. The outcome is now taken on arrival, and the lock-loss test waits for the abandoned request to finish. Test-only; no product change.
