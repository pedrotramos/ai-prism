# OAuth app connection (optional)

**English** · [Português (Brasil)](pt-BR/oauth-connection.md) · [Español](es/oauth-connection.md)

> **Planned for a future version.** AI Prism 2.0.0 does not ship the OAuth app connection: the admin card, the account-menu
> row and the budget notice are hidden, and the app makes no request to `/api/oauth-connection`. This page describes the
> planned feature and does not apply to 2.0.0.

AI Prism works fully without this connection. It exists for two optional features that need a user's own Databricks
token while the user is not in the app:

- **Schedules on time (offline)**: a schedule that reads company data runs at its slot with the owner's permissions.
- **Budget usage**: showing how much of the user's Unity AI Gateway budget has been used.

Without the connection, the app is in the **no-connection mode**: a schedule that reads company data runs when its owner
opens AI Prism (not at the slot), and the account menu says the budget is not shown, with the reason. Your limits
still apply in Unity AI Gateway either way. Schedules that use no company data are not affected.

> **State in this release:** both features are marked *not available in this version* (the build flags
> `OAUTH_CONNECTION_SUPPORTED` in `shared/oauthConnection.ts` are `false`). The admin card and the notices exist so the
> state is explicit; the checkboxes stay disabled until a later release turns a feature on.

## What an administrator decides

Settings → Administrators → **OAuth connection**:

1. The header always says the feature needs an OAuth integration (a *custom OAuth app*) created by a Databricks
   **account admin**, with the redirect URL and scopes shown there.
2. **Enable OAuth connection** is the switch. Off is the default. Each feature has its own checkbox; one that this
   release does not support is disabled and says so.
3. **Verify** makes one call to the workspace token endpoint with the app's client credentials and a deliberately
   invalid authorization code. `invalid_grant` means the integration recognised the client; `invalid_client` means the
   client ID or secret is wrong. It never changes anything and never shows a secret.
4. The status line says which of these holds: *off*, *incomplete* (what is missing), *unreachable* (a fixed code and the
   time), *configured but not verified*, or *working* (how many users authorized or need to authorize again; never who).

Every change is recorded in the admin audit trail (`oauth_connection.update`). There is no background check: the status
changes only on a real token call or when you press Verify.

## Creating the integration (account admin)

1. In the Databricks account console, open **Settings → App connections** and add a **custom app connection**.
2. Make it a **confidential client** (it has a client secret).
3. **Redirect URL:** `https://<your-app-url>/api/oauth-connection/callback`.
4. **Scopes:** `openid`, `email`, `offline_access`, plus the scopes of the features you enable. The card lists the exact
   set it will request. Never `all-apis`.
   - Schedules on time: `sql`, `dashboards.genie`, `vector-search`, `ai-gateway`.
   - Budget usage: `billing`.
5. **Token lifetime:** set the access-token TTL short (the platform default is fine). AI Prism's defaults for an offline
   authorization are a **30-day sliding refresh** and a **90-day absolute cap**, and it warns the user **7 days before**
   the cap. Users authorize again after it ends.

## Configuring the app (operator)

Three values reach the app as environment variables, from secret resources, never as literals in `app.yaml` (see the
commented entries there and `bundle/optional/oauth-connection.yml.example`):

| Variable | Content |
|---|---|
| `OAUTH_CONNECTION_CLIENT_ID` | the integration's client ID |
| `OAUTH_CONNECTION_CLIENT_SECRET` | the integration's client secret |
| `AI_PRISM_TOKEN_KEYS` | `k1:<base64 of 32 random bytes>[,k0:<…>]`: the first key encrypts the stored tokens, all keys decrypt |

The admin card shows only whether each one is present, never its value. A missing or malformed value shows as
*incomplete* and every user stays in the no-connection mode.

**Rotating the client secret** means creating a new integration (new client ID and secret) and updating both
variables; every user then authorizes again (their old authorization belongs to the old client). To rotate the token
keys, put the new key first and keep the old one until users have refreshed.

## What users see

- While the administrator has not configured the connection, users see **no budget element at all**, and the Schedules
  entry (visible to everybody) is disabled, with a tooltip on hover and on keyboard focus: *Schedules are turned off
  because the administrator has not set up the app's OAuth connection yet.* Every schedule runs with the user's own
  credential, so without the connection none can run.
- When the connection is configured but failing, or the user must act, the account menu says so (*Authorize*,
  *Authorize again*).
- When the connection is working and a feature is on, a row shows *authorized* or *not authorized* with *Authorize*,
  *Renew* or *Revoke*. Administrators also see a line when the connection is enabled but not working.
- Nothing here is on the login or chat path: opening the menu is the only thing that asks for the status, once.
