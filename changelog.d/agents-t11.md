### Added

- **Per-user login for A2A agents (`oauth2-user`, agents, T11).** An A2A agent can use each person's own account instead of an
  app credential. The administrator registers the login provider in Settings → Agents → Login providers (OAuth)
  (`/api/admin/a2a-oauth-providers`, audited as `a2a_oauth_provider.upsert` and `.delete`): authorization and token endpoints,
  client ID, scopes, and the addresses allowed to receive the token (`hostPatterns`). A client secret, if the provider requires
  one, is only a Unity Catalog reference (`catalogo.esquema.segredo`); the value is never typed, stored or returned. Registering the
  agent requires a provider that exists and whose addresses include the agent's own address.
- **"Autorizar" card in the chat and "Minhas conexões" in the settings.** When the agent replies `auth_required`, the message shows a
  card with the provider and the reason; Authorize opens the provider in another window and, on return, "Tentar novamente" redoes the turn
  through the same path as Retry. In Settings → MCP, "Minhas conexões" lists each provider, shows whether the person is connected and
  allows Connect, Reconnect and Disconnect (which deletes their tokens). Texts in Portuguese, English and Spanish.
- The key that encrypts the tokens (`A2A_TOKEN_ENC_KEY`, 32 bytes in base64) comes from an app secret; see
  `bundle/optional/a2a-token-key-secret.yml.example` and the new block in `app.yaml`. The provider's return address is the app's
  `DATABRICKS_APP_URL` (or `A2A_OAUTH_REDIRECT_BASE`), and it is shown on the administrator screen so it can be registered with the provider.

### Security

- **OAuth flow with PKCE (S256) and a sealed `state` (agents, T11).** The `state` carries the verifier and the email encrypted
  (AES-256-GCM) and is valid once, for up to 10 minutes, **across all replicas**: its use is recorded by a single atomic statement
  in a Postgres table (`a2a_oauth_states`, only the nonce hash and the expiry; expired rows are deleted on each use). It is only
  accepted for the same person and the same browser (`HttpOnly`, `SameSite=Lax` cookie, restricted to the flow's path), and a
  return that does not prove it is theirs (including the provider's `?error=`) never deletes the cookie of a flow in progress. A
  rejected attempt does not reach the provider. The redirect always goes back to a fixed path of the app itself, with only the
  provider id and a code from a fixed set: never a token, code or provider text.
- **The person's token only goes to the provider's addresses (agents, T11).** The OAuth token is sent only to hosts that match the
  provider's `hostPatterns`, over https, and a Databricks token is never used as a fallback. Tokens are stored encrypted
  (`user_oauth_tokens`, readable only by the person themselves), are renewed before they expire (a single renewal for concurrent
  calls), and a renewal refused by the provider disconnects the person by deleting **only the version they renewed**
  (compare-and-delete in one statement): a newer credential saved by another replica is never deleted. A transient failure keeps
  the connection.

### Fixed

- **Authorize opens the window and the card switches to "aguardando" (agents, T11).** The window was opened with `noopener`, which
  makes `window.open` return `null` even when it opened; the card treated that as a blocked popup. It now opens normally and cuts
  the `opener` right after.

- **A newer credential that expired during the race is never sent (agents, T11).** When the compare-and-delete of a refused
  renewal deletes nothing, the newer credential saved by another replica goes through the same validity rule (expiry with margin).
  If it expired, it is renewed **only once** with its own refresh token, under the same rules; if that fails or is not possible,
  the agent replies `auth_required`. No loop, and no credential saved in the meantime is deleted.

### Deploy notes

- Migration 0052 creates `a2a_oauth_states` (the shared single-use record of the `state`; RLS ENABLE + FORCE, with `.down.sql`). DDL only, idempotent.

- Migration 0050 adds the column `chat_tool_calls.agent_meta` (the "Autorizar" notice of an A2A agent is stored with the call, so it
  carries on in the conversation after the response ends). DDL only, idempotent, with `.down.sql`.
- To use `oauth2-user` agents, configure the `A2A_TOKEN_ENC_KEY` secret (see `bundle/optional/a2a-token-key-secret.yml.example`) and
  register the return address shown on the administrator screen with the login provider.
