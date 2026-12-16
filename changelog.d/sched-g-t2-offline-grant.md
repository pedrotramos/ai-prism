### Added

- **The offline grant service for scheduled tasks** (`server/scheduler/offlineGrant.ts`, no route or screen yet): `begin` builds the authorize URL (PKCE S256, exactly the allowlisted scopes, a sealed single-use `state`), `complete` stores the grant only after the sign-in is proven to be the owner (state, browser cookie, `x-forwarded-email`, SCIM `Me`), the scopes contain the allowlist and none of the forbidden set (`all-apis`, `jobs*`, `workspace*`, `sandbox`, `files*`, ...) and a refresh token came back, `mint` refreshes into a short-lived access token under a cross-replica lock, calls the token endpoint exactly once (never inside a database callback the pool may re-run), and saves the rotated refresh token in its own commit before the access token is used; client authentication form-encodes the client id and secret (RFC 6749 §2.3.1), for the A2A OAuth flow too, `state` and `revoke` read and delete the owner's grant. Every failure is a fixed code; no token, secret, code or key is ever logged or returned (`shared/schedulesOauth.ts` holds the scope lists and every assumption about the platform's behavior).

### Deploy notes

- No migration and no new environment variable: the integration is read from the existing `OAUTH_CONNECTION_CLIENT_ID` / `OAUTH_CONNECTION_CLIENT_SECRET`, `DATABRICKS_HOST` and `AI_PRISM_TOKEN_KEYS`. Nothing calls the service yet.
