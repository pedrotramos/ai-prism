### Changed

- **No real e-mail addresses in the repository**: the local-dev identity fallback, the env example, the e2e shell spec and the fixtures now use synthetic `example.com` addresses, and a new test (`tests/privacyEmails.test.mjs`) fails when a tracked file contains an e-mail on a non-reserved domain, with a small explicit allowlist. Set `DATABRICKS_USER_EMAIL` in `.env.local` to keep your own identity in local dev.
