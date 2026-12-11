### Fixed

- **Two E2E tests stop flaking in CI**: the Artifacts tab states test (now with the projects list actually empty, instead of depending on a single frame of an inherited empty list) and the Python switch test in Tools (the `/api/tool-policy` stub now keeps state, since the app re-reads the policy after each PUT). No product change, no assertion or worker changes.
