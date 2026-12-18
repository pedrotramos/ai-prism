# ADR 0023: A2A credential strategies

- **Status:** Accepted
- **Date:** 2026-12-10
- **Scope:** `server/a2aAuth.ts`, `server/a2aGuard.ts`, `server/a2aClient.ts`, `server/a2aSecrets.ts`,
  `server/a2aOauth.ts`, `server/routes/a2aOauth.ts`, `server/routes/adminAgentCatalog.ts`, migrations
  `0045_agent_catalog` and `0052_a2a_oauth_state_ledger`, `app.yaml`

## Context

An A2A agent is run by someone else, on a host the app does not control. The credential decides what that host learns
and who it thinks is calling. Forwarding the user's Databricks token to an arbitrary host would leak it; refusing every
external host would leave only the workspace's own agents.

## Decision

Each catalog entry has one strategy. The credential is bound to an `allowUrl` inside the egress guard (`a2aGuard`),
which every request uses, so nothing downstream can send it elsewhere.

- **`databricks-obo`**: the invoker's Databricks token, only to this workspace, its Apps and `databricks:` entries of
  `A2A_ALLOWED_HOSTS`.
- **`oauth2-user`**: the invoker's own token at the provider, via authorization code with PKCE, only to the provider's
  host patterns. With no connection the call answers `auth_required` and sends nothing.
- **`app-credential`**: a secret the app reads, for one agent an admin opted in; the chip **Runs as the app** says the
  remote loses per-user authorization.

A Databricks token is never the credential of an external host and never the fallback of another strategy.

**D112: the app credential is a Unity Catalog Secrets reference.** The catalog stores only `catalog.schema.secret`. The
app's service principal reads it at call time (`include_value=true`), after the admin grants `USE CATALOG` and, on the
schema, `USE SCHEMA` and `READ SECRET`. The value lives in an in-memory cache with a TTL (`A2A_SECRET_TTL_MS`, five
minutes by default, 10 s to 15 min), shared by concurrent misses, never written to the database, a log or a response.
After a UC failure the expired value is not served. A 401 or 403 from the remote invalidates the entry and reads once
more, so rotation needs no restart. The entry cannot be turned on until the app can read the secret.

**`oauth2-user` refresh rules.**
- The flow `state` is sealed (AES-256-GCM), bound to the user and the browser, valid ten minutes, and **single use**:
  a Postgres ledger (`a2a_oauth_states`) consumes it with one atomic `INSERT ... ON CONFLICT DO NOTHING`, so a replay
  fails on every replica.
- A token is refreshed shortly before it expires; **an expired token is never sent**, and there is no refresh loop.
- When the provider refuses a refresh with `invalid_grant`, the user is disconnected by a **version-scoped
  compare-and-delete**: it deletes exactly the credential it refreshed, so a newer one saved by another replica meanwhile
  is used and kept. A provider that is down is `unavailable` and the connection stays.

## Consequences

- An external host never sees a Databricks token, and a card cannot steer a token to another host.
- `app-credential` trades per-user authorization for a governed secret; that is why it is per agent, by an admin, and
  visible.
- Running more than one replica needs `A2A_TOKEN_ENC_KEY` to be the same on all of them.

## Rejected

- **Forwarding the OBO token to external hosts.**
- **The `@a2a-js/sdk`.** It is below the precedent bar and its transport sits outside the guard; the client is a thin
  JSON-RPC layer over the guarded fetch.
- **An in-process state set for OAuth.** It breaks single use across replicas.

## Rollback

Turn the entry off in **Settings → Tools → A2A agents**, or remove it; **Disconnect** deletes a person's tokens.
