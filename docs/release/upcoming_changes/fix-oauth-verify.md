### Fixed

- **The OAuth **Verify** button (and the deploy's `verify:` step) no longer reports a healthy integration as `internal`**: Databricks answers a known client with `400 invalid_request` "Invalid authorization code" (not `invalid_grant`), and an unknown client id with `401 invalid_client`. Both are now classified correctly. The false failure made schedules show as unreachable for up to 15 minutes after a verify; the next successful verify clears it. The response body is still never stored, logged or returned.
