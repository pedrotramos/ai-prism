### Added

- **The routes that let a user authorize her scheduled tasks to run while she is offline** (`server/routes/schedulesGrant.ts`; nothing in the UI calls them yet): `GET /api/schedules/grant` (her own state), `GET /api/schedules/grant/start` (a 302 to the platform's sign-in with a `__Host-` HttpOnly nonce cookie; `return` must be a hash route such as `#/schedules`, so an absolute URL, `//host` or `javascript:` is refused), `GET /api/schedules/grant/callback` (the state is single use, expires after 10 minutes, and must match the browser's cookie and the signed-in user; a popup gets a small page, served with a per-response CSP nonce, that tells the opener through `BroadcastChannel` with a `localStorage` fallback and closes itself, and the redirect mode returns to the chat route) and `DELETE /api/schedules/grant` ("Desativar": the grant is deleted and her active schedules pause as `not_authorized`). A completed grant resumes the owner's schedules that were paused for lack of one, with the next run computed from now (a slot missed while paused is never back-filled). Another user's grant cannot be addressed, and no code, state, nonce or token reaches a body, a redirect or a log line.

### Deploy notes

- No migration and no new environment variable (`SCHEDULES_ENABLED=1` gates `start` and `callback`; `GET` and `DELETE` always answer for the caller).
