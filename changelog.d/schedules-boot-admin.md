### Fixed

- **Schedules: the first deploy creates the first token key without a restart**: the key rotation no longer runs before the database migrations are applied. It waits until the schema is current (the first request applies the migrations) and retries at the next wake instead of an hour later, so the first authorization finds a key.
- **Schedules admin: the panel says why schedules cannot run yet**: the Scheduled tasks card in Settings → Agents lists what is missing (the sign-in integration and/or a usable key in the key store: "ready" now means what the authorization start needs, so it no longer says ready while the first key does not exist) and what to do (the account administrator reruns the deploy with `--account-profile`). Switching schedules on before that still saves.
- **Schedules page: one card per state**: an administrator on a deployment without the account setup sees the setup note instead of the "not set up by your administrator" hover as well, and the "schedules were not paused" sentence only appears when there are schedules.
- **Schedules admin: a slow key store no longer reads as "not ready" while authorization works**: the panel waits at most five seconds for the key ring the authorization start uses; a ring that has not answered by then is reported as undecided (ready), and only an answer (a refusal, or a ring that cannot encrypt) makes it not ready, exactly as the start decides.
- **Schedules: when the authorization window cannot start, it shows a short page instead of raw JSON**: the key store unreachable ("try again in a moment"), the sign-in integration not configured, or any other refusal, in Portuguese, English or Spanish. It tells the schedules page at once and closes itself (or offers the way back). The page carries no cause or secret; programmatic callers still get the JSON.

### Changed

- The Portuguese list title in the admin schedules panel is "Lista de agendamentos" (it repeated the card title above it). `docs/schedules.md`: raise `AGENTS_MAX_CONCURRENT_RUNS` (default 2, maximum 20) for workspaces with many users.
- The OAuth connection admin card now shows the key store: backend, location, why, and what the ring's state means with the action for it (ok, draining, exposed, missing), in pt, en and es.
