### Security

- **Unverified identity fails closed for changes (S-01)**: in identity-binding `enforce` mode, when the workspace cannot answer `SCIM /Me` (timeout, 5xx, missing scope), every mutating request (any method other than GET, HEAD or OPTIONS) and every admin route now gets 503 `{code:'identity_unverified'}` with `Retry-After`, instead of going through on an unproven `x-forwarded-email`. The log carries a structured warning without the token. `verified` and `mismatch` behave as before; the rule applies in `enforce` only (`warn` and `off` are unchanged). It runs before feature gates and before routing, so a disabled admin feature and an implicit OPTIONS on an admin path also answer 503. "Admin route" is defined once, in `requireAdmin`, and a route-table test fails if any `requireAdmin` route escapes the policy (`server/identityPolicy.ts`, `server/identityBinding.ts`).

### Changed

- **Read-only requests still pass during a SCIM outage**: GET, HEAD and OPTIONS on non-admin routes keep the allow-and-warn behaviour, and a stream that is already open is not torn down. Starting a turn is a POST, so it is refused during an outage. The A2A OAuth and schedule-grant start/callback GETs are treated as writes, and the seeded-price cleanup in `GET /api/models` waits for a verified identity. `SECURITY.md` and its translations now describe the policy.
- **Retryable message in en, pt-BR and es**: the client shows "We couldn’t verify your identity right now…" for a 503 `identity_unverified` and does not sign the person out. The operator note is in `docs/operations.md`.
