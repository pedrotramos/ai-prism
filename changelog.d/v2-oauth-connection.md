### Added

- **Optional app OAuth connection, with explicit state.** AI Prism gains an optional "OAuth
  connection" capability (an OAuth integration created by an account admin) that, in the future, will support scheduled runs at the set time and
  budget consumption. In this version both features are not yet available (build flags off), and the
  app works entirely in no-connection mode. In Settings → Administrators there is an "OAuth connection" card that
  says the feature requires the integration, shows the redirect and scopes, has the switch to enable it, a checkbox
  per feature (disabled with the reason) and the Verify button (one call to the token endpoint; never shows
  a secret). While the administrator has not configured the connection, users see no budget element and the Schedules entry stays visible but disabled, with a hint on hover and on keyboard focus; when the connection is enabled but fails, the administrator sees a line in the account menu. A single `capability(email)` function decides, never throws and
  never calls the network, and is not on the login or chat path. New routes: `GET /api/oauth-connection`,
  `GET`/`PUT /api/admin/oauth-connection` (audited as `oauth_connection.update`) and
  `POST /api/admin/oauth-connection/verify` (6 per minute). Migration `0042_oauth_connection` stores only the health of the
  token endpoint (one row, written by the `oauth_connection_report` function). Guide: `docs/oauth-connection.md` (EN,
  pt-BR and es).

### Deploy notes

- Migration `0042_oauth_connection` is additive and runs by itself at boot. To offer the connection in the future, see
  `bundle/optional/oauth-connection.yml.example` and the commented entries `OAUTH_CONNECTION_CLIENT_ID`,
  `OAUTH_CONNECTION_CLIENT_SECRET` and `AI_PRISM_TOKEN_KEYS` in `app.yaml`. Without them nothing changes.
