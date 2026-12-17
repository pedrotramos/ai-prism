# Scheduled tasks

**English** · [Português (Brasil)](pt-BR/schedules.md) · [Español](es/schedules.md)

A scheduled task is a question that AI Prism asks again for you at a time you choose (every hour, every Monday at 8:00).
Each answer lands in a chat of yours, with an unread dot on **My schedules**, **even when you are not signed in**. The turn
runs **as you**: with your own permissions on every table, tool and model, exactly as if you had typed the prompt.

This page explains how that works for a user, the one-time step when you deploy, why there is nothing to rotate afterwards,
what is stored where, how to switch it off, how to fix each error code, how to audit it and what to do in an incident.

> **Status: off by default.** Set `SCHEDULES_ENABLED` to `'1'` in `app.yaml` (a commented line is there), redeploy, finish
> the [one-time deploy step](#the-one-time-deploy-step) and let an administrator turn the envelope on in Settings. See
> [Turning it on and off](#turning-it-on-and-off).

## How it works (for a user)

1. **Ask in chat.** You get an answer, then say "repeat this every hour".
2. **Confirm the card.** The assistant proposes a **schedule card** (question, frequency, next run). Select **Schedule**.
3. **One authorization window, once.** The first time, a small window opens, says "Connecting with your account…" and
   closes by itself in a second or two. You are authorizing AI Prism to run your schedules with your permissions while
   you are offline. Later schedules open no window. If the browser blocks the window, the card offers **Authorize**, which
   does the same in the same tab and brings you back to the chat.
4. **It runs while you are offline.** Nothing is visible and nothing needs your browser. At each slot the app runs the turn
   as you, through the same path as `/api/chat` (your tools, admission checks and cost cap).
5. **Results are chats.** Each run is one chat, titled with the question and the time. **My schedules** shows the last run
   and opens it.

**The consent screen, once.** The first time a user authorizes, Databricks shows its own consent screen for what AI Prism may
use on their behalf. Every later authorization, including **Renew**, is silent: the window opens and closes by itself.

**What a scheduled turn can and cannot use.** Its permissions are narrower than a chat's: it cannot write files, start jobs or
touch the workspace. A tool that needs more is withheld, never attempted, and the card says so before you confirm (see
[what a scheduled run can use offline](#what-a-scheduled-run-can-use-offline)).

**Renew.** The authorization lasts 365 days. In its last 30 days a banner shows the date and says your schedules keep running
until then, with a **Renew** button: one click opens the same self-closing window and starts a new 365 days. After the date,
schedules pause until you renew.

**Deactivate** any time in **My schedules**: the authorization is deleted and every schedule of yours pauses.

## The one-time deploy step

Two people, once. Nothing here repeats.

1. **An account admin creates the integration** (a public OAuth app integration in your Databricks account) and the
   deployer grants the app's service principal what it needs in Unity Catalog. One command does both:

   ```bash
   ./deploy.sh --account-profile <ACCOUNT_PROFILE> <PROFILE>
   ```

   It runs `scripts/schedules-oauth.sh`, which is idempotent: it finds the integration by name or creates it
   (`confidential: false`, PKCE S256, single-use refresh tokens, a 90-day sliding refresh and a 365-day authorization lifetime), keeps its
   redirect URL (`<app url>/api/schedules/grant/callback`) and scopes in sync with the app, and writes the **client id**
   (it is not a secret) as a plain `OAUTH_CONNECTION_CLIENT_ID` value in `app.yaml`.
2. **Unity Catalog grants to the app's service principal**, on the app's schema (made by the script when the deployer owns
   it; otherwise a schema owner runs them once):

   ```sql
   GRANT USE CATALOG ON CATALOG <catalog> TO `<app service principal application id>`;
   GRANT USE SCHEMA, CREATE SECRET ON SCHEMA <catalog>.<schema> TO `<app service principal application id>`;
   ```

   Nobody else gets `READ SECRET`. The app owns what it creates, so it can read, update and delete its own key secrets.

**Without an account admin**, `deploy.sh` still completes and prints one line with the command an account admin runs
(`./deploy.sh --account-profile <ACCOUNT_PROFILE> --schedules-oauth-only <PROFILE>`). Until then schedules show as
*not configured*: the tab is disabled with a hover that says the administrator has not set them up.

**Check:** Settings → Administrators shows the integration (public, client id, policy), the key ring and a **Verify** button
(`POST /api/admin/oauth-connection/verify`, one deliberately invalid call, never changes anything).

## Nothing to rotate

After that step nobody rotates anything, ever.

- **No client secret.** The integration is a *public client*: there is no secret to expire or leak, and no way to rotate one
  anyway (the platform has no rotate call; the only way to a new secret is a new integration, which would make every user
  authorize again). RFC 9700 §2.2.2 accepts a public client whose refresh tokens rotate, and these do.
- **Single-use refresh tokens.** Every use returns a new refresh token and the old one is spent; the new one is saved in the same database transaction before the access token is used. The platform tolerates a reuse of a spent token for a very short while (about a second worked in the live check) but not for long: a reuse after about two minutes was refused and **also revoked the newer token**, ending the whole grant. So a spent token is never presented again, and the app guards that with a per-owner database lock and an in-flight marker (`shared/schedulesOauth.ts:50-51`).
- **90-day sliding refresh, 365-day authorization.** A refresh token is good for 90 days from its last use, and the
  platform requires an absolute limit with single-use tokens, at most one year, so each authorization lasts 365 days from the
  moment it was given (the app records the end date; a rotation never moves it). **Renew** in the last 30 days gives a new one.
  Schedules keep running until the date. A changed policy applies to new authorizations only. The app keeps the refresh
  alive by itself: at most once an hour, a grant not refreshed for 7 days is used once (the access token is discarded), but only
  for an owner who still has an enabled schedule and who is still active and still has `CAN_USE` on the app. A user who
  never comes back and has no schedule is not kept alive: their grant lapses and their row is deleted with their last schedule.
- **The encryption key rings itself.** The refresh tokens are encrypted with a key that lives in **Unity Catalog secrets**
  (never in an environment variable, a secret scope or the database), named `<catalog>.<schema>.schedules_token_key_k<N>`.
  The app creates `k1` the first time, creates `k(N+1)` when the newest key is older than 90 days, and every replica
  adopts it within minutes (the key list is cached for 10 minutes). Rows move to the new key on their next write, which the
  keep-alive guarantees at least weekly. `kN` is deleted when no row carries it or 97 days after its successor, whichever comes
  first; a row still on it by then was not refreshed for 90 days and is marked expired. A failed rotation leaves the old
  key working. Only one replica rotates at a time (an advisory lock), and the database holds no key material, only key ids
  and dates.

**Nothing needs an administrator.** The key and the refresh rotate by themselves; the only recurring action is a user's own
one-click **Renew**, once a year, shown 30 days ahead. The admin card has an incident-only **Rotate key now** button (see the
[runbook](#incident-runbook)): it calls `POST /api/admin/schedules/rotate-key`, admin only, and writes a `started` audit row
**before** it acts, so if the audit cannot be written nothing is rotated; a second row records how it ended
(`server/routes/schedulesRotateKey.ts:1-11,39-62`).

## What is stored where

| What | Where | Notes |
|---|---|---|
| Client id of the integration | `app.yaml` (plain value) | not a secret |
| Refresh token, one per user with a schedule | Lakebase, table `schedule_grants`, encrypted (AES-256-GCM, bound to the owner and the client) | row-level security: the owner only; an administrator sees counts, never rows |
| Access token (one hour) | memory, for the length of one dispatch | never stored, never logged |
| Token key ring | Unity Catalog secrets, owned by the app's service principal | read through the Unity Catalog REST API with the app's own platform credential |
| Key ids and dates | Lakebase, table `schedule_token_keys` | no key material |
| Schedules, runs, dispatches | Lakebase | unchanged |
| Prompts and answers | the user's own chats | as in chat |

No token, refresh token, key or code is ever written to a log, a response body or an audit row. Only fixed codes are.

**The scope allowlist.** A scheduled turn requests `OFFLINE_SCOPES` plus the sign-in scopes `BASE_SCOPES` (`openid`, `email`, `offline_access`) and nothing more (`server/scheduler/offlineGrant.ts:351`). `OFFLINE_SCOPES` (`shared/schedulesOauth.ts:7`) is: model serving, SQL, Genie, vector search, AI Gateway and reading the
current user. It never has `all-apis`, `jobs`, `workspace`, `sandbox`, `files`, `apps`, `clusters`, `pipelines` or `postgres`
(`FORBIDDEN_SCOPES`): nothing that can write or run code as the user. This is enforced three times: the deploy script, a
lint test over the two lists and the authorization callback, which refuses a grant carrying one (`grant_scope_invalid`). The callback accepts a grant only if it holds every offline scope and none of the forbidden ones; it does not require the platform's echo to be identical, and compares equivalent scope names by alias (`SCOPE_ALIASES`, `shared/schedulesOauth.ts:95-100`).

**What the `genie` scope can do.** The platform's `genie` scope lets AI Prism, acting as you, also edit Genie spaces that you
can edit. AI Prism's scheduled runs only list, read and ask: a lint test fails the build if any server code calls PATCH, PUT
or DELETE on `/api/2.0/genie/spaces` (`server/scheduler/schedule.lint.test.ts:128-142`, PR #380). `dashboards.genie` is not
requested.

## What a scheduled run can use offline

A scheduled run holds only the offline grant, so each tool is classed before the run (`offlineToolClass`,
`shared/schedulesOffline.ts:73-91`, PR #380). An `interactive_only` tool is **withheld** from the run, never attempted: the
card names it before you confirm, the run chat opens with a notice, and the run still succeeds. A withheld tool never pauses
a schedule.

| Tool | Offline | Why |
|---|---|---|
| Genie One (company data) | `offline_ok` | works with the `ai-gateway` scope (checked live) |
| Web search | `offline_ok` | works with the `ai-gateway` scope (checked live) |
| Genie spaces | `offline_ok` | `genie` scope; list, ask and read only |
| Vector Search | `offline_ok` | `vector-search` scope |
| SQL (tables and functions) | `offline_ok` | `sql` scope |
| Model serving | `offline_ok` | `model-serving` scope |
| Image generation | `interactive_only` | needs Files (the Unity Catalog volume) |
| Unity Catalog skills | `interactive_only` | read through Files |
| Files | `interactive_only` | `files` is forbidden offline |
| Agents | `interactive_only` | not proven offline |
| Other gateway MCP services | `interactive_only` | not proven offline |

If the app's own boot-time check finds that the gateway refuses the offline grant, Genie One and web search become
`interactive_only` too (reason `gateway_mcp`, `shared/schedulesOffline.ts:83`).

## Limits and the admin envelope

- **One fire an hour per schedule, at most.** A frequency whose two next fires, over 7 days, are less than 60 minutes apart
  is refused with `frequency_too_high`. The admin's minimum can only raise it. There is **no total per user**: three hourly
  schedules are fine.
- **Per user:** a maximum number of schedules (envelope). **Per run:** the cost cap (`maxRunCostUsd`) and the user's budgets,
  as in chat.
- **Envelope (admin, Settings → Agents → Scheduled tasks):** on/off, maximum cost per run, maximum schedules per user, hourly
  floor. Turning it off stops claims at once, and while it is off **no user token is presented for any reason**: no runs, no keep-alive mints, no boot self-check (key-ring rotation may continue; it holds no user token). Grants keep ageing meanwhile: turning it on resumes the keep-alive on the next existing database wake, and a grant that passes its 90-day refresh window while the envelope was off needs its owner to **Renew**. Turn schedules on or off only
  there (or `PUT /api/admin/schedules/settings`): the write and every claim are serialised in the database, so no new run
  starts after the off is committed. A manual SQL `UPDATE` of `schedules_enabled` bypasses that fence.
- **Never run the engine locally against a shared database.** The engine, the keep-alive and the key rotation start only
  inside the deployment of record (`DATABRICKS_APP_NAME`, checked against `SCHEDULES_APP_NAME` when set), or with
  `SCHEDULES_ENGINE_LOCAL=1` on a database whose `app_settings` marks it non-production
  (`server/scheduler/engineGuard.ts:1-23`, PR #380). A local process on the shared database would present real users' refresh
  tokens, which can destroy them. **A point-in-time restore or a branch copy of the database ends every grant** (the copy
  holds spent refresh tokens of a single-use family): after one, every user selects **Renew** once.
- **Cost.** Zero job compute: there is no job, notebook or cluster. The LLM cost lands on the user (`requester` is the
  user, with the app's usage context) in the usage ledger with kind `scheduled`, and the user's budgets apply.

## Turning it on and off

1. Prerequisites: Unity Catalog secrets available on the metastore (see [the fallback](#if-unity-catalog-secrets-are-unavailable)),
   users hold `CAN_USE` on the app, and the app can reach the workspace host for the token endpoint.
2. Do the [one-time deploy step](#the-one-time-deploy-step), set `SCHEDULES_ENABLED` to `'1'` in `app.yaml`, redeploy.
3. An administrator turns the envelope on in **Settings → Agents → Scheduled tasks**.
4. **Kill switches, from the gentlest.**
   - *Envelope off* (immediate): nothing is claimed, run or minted for a user. Schedules and grants stay; turning it on resumes them with no back-fill (a grant that aged past 90 days meanwhile needs **Renew**).
   - *Remove `SCHEDULES_ENABLED` and redeploy*: the routes answer 404 and the engine stops. Tables stay.
   - *Delete the integration* (an account admin, `databricks account custom-app-integration delete <id>`): every refresh
     token is refused: the token endpoint answers `401 invalid_client` (observed live; how long a live grant takes to stop was not measured). This is the kill switch for everyone. See the [runbook](#incident-runbook).
   - Until the old per-user bridge is removed, `SCHEDULES_IDENTITY=bridge` restores it. The default is `grant`.

## Offboarding

- **Deactivated user:** the refresh is refused and the app also checks `active` at every mint: the code is `owner_inactive`
  and, in one transaction, **all** the person's schedules pause as `paused_system('owner_inactive')`. The admin list shows
  them under "inactive". Nothing runs as the service principal.
- **User loses `CAN_USE` on the app:** `app_access_revoked`, the same pause.
- **User loses a data grant:** the tool fails inside the turn, as in chat.
- **User clicks Deactivate:** the row is deleted and schedules pause as `not_authorized`. The platform has no revoke call, so
  the last access token (one hour) simply expires; a stolen refresh token would outlive it, which is why the
  [runbook](#incident-runbook) deletes the integration.
- **Re-activated user:** authorizes once again; the schedules resume with no back-fill.
- **App deleted:** nothing can mint. Delete the integration to end the refresh tokens.

## If Unity Catalog secrets are unavailable

On a metastore without Unity Catalog secrets, or when the grant above is missing, **schedules are disabled**: the tab is off
and the admin card says "Unity Catalog secrets unavailable to the app". This is deliberate: AI Prism never keeps this key
in a workspace secret scope. (An operator who accepts that trade-off can set `SCHEDULES_KEY_STORE=secret_scope` and put the
key ring in `AI_PRISM_TOKEN_KEYS`; it is never the default, the card discloses it and it is the one setup that needs manual
key rotation.)

## Troubleshooting

Every code below appears on the run, on the card or in the admin view. **Renew** means: open **My schedules** and select
**Renew** (the same one-click window as the first time).

### Grant codes (`GrantCode`, `shared/schedulesOauth.ts`)

What happens to a due slot is in `grantDisposition` (`server/scheduler/grantDispatch.ts`): **pause** (the owner's schedules
pause as `paused_system` with this reason), **retry** (retried at the next tick within the grace period, then the run is
`skipped`; nothing pauses) or **skip** (the slot is skipped; nothing is counted as a failure; nothing pauses).

| Code | Slot | Meaning | Fix |
|---|---|---|---|
| `not_authorized` | pause | No grant (never authorized, or Deactivate) | Schedule again or **Renew** |
| `grant_expired` | pause | The 365-day authorization ended, the refresh lapsed (90 days unused), or the row was on a retired key | **Renew** |
| `grant_revoked` | pause | The platform answered that the grant was revoked, **or the integration was recreated**: the grant's client id no longer matches, so nothing is sent to the platform and nothing is written (`server/scheduler/offlineGrant.ts:456`) | **Renew**; if unexpected, see the [runbook](#incident-runbook) |
| `owner_inactive` | pause | The owner is not an active workspace member | Re-activate the account, then resume the schedules |
| `app_access_revoked` | pause | The owner no longer has `CAN_USE` on the app | Grant `CAN_USE`, then resume |
| `grant_identity_mismatch` | pause | The account that authorized is not the signed-in user (a shared browser) | Sign in as the right user and **Renew** |
| `grant_scope_invalid` | pause | The grant lacks an offline scope or carries a forbidden one | An admin re-runs the deploy script (scopes), then **Renew** |
| `grant_undecryptable` | pause | The row cannot be decrypted (its key is gone) | **Renew**; if many users, check the key ring on the admin card |
| `oauth_not_configured` | skip | Admin-level: the integration is missing or disabled (`invalid_client`) | An account admin runs `scripts/schedules-oauth.sh --account-profile <ACCOUNT_PROFILE> --recreate-integration <PROFILE>`; users are not paused |
| `token_endpoint_unavailable` | retry | The token endpoint answered 5xx or timed out | Nothing; transient |
| `key_unavailable` | retry | The Unity Catalog secrets API is unreachable and no key ring is cached | Nothing; transient, never the user's fault |
| `lease_lost` | retry | Another process was refreshing the same grant | Nothing; transient |

### Routes and the authorization window

| Code (HTTP) | Where | Meaning |
|---|---|---|
| `feature_off` (200, field `capability`) | `GET /api/schedules/grant` | `SCHEDULES_ENABLED` is not `'1'`; the UI shows the disabled state |
| `schedules_disabled` (404) | every other `/api/schedules/grant*` | `SCHEDULES_ENABLED` is not `'1'` |
| `invalid_state` / `state_expired` / `state_used` (400) | callback | The return is not the one this browser started, took over 10 minutes, or was already used. Start again |
| `denied` (400) | callback | The user declined in the window |
| `grant_scope_invalid` / `grant_expired` / `grant_revoked` / `grant_undecryptable` / `not_authorized` (400) | callback | See the table above |
| `app_access_revoked` / `owner_inactive` / `grant_identity_mismatch` (403) | callback | See the table above |
| `key_unavailable` (503, `Retry-After: 30`) | start, callback | Transient; try again (`server/routes/schedulesGrant.ts:188,213`) |
| `token_endpoint_unavailable` (503, `Retry-After: 30`) | callback | Transient; start again |
| `oauth_not_configured` (503, no `Retry-After`) | start, callback | Admin-level; the administrator must fix the integration |
| `invalid_return` / `invalid_request` (400) | start | The return route is not an allowed hash route |
| `internal_error` (500) | any | The server log has a fixed code; try again, then check the database and the app log |

`token_expired`, `turn_limit`, `turn_start_failed`, `turn_failed` and `no_turn_starter` describe the turn itself: the chat
shows the error, `turn_limit` waits for a free slot, and after the failure threshold the schedule pauses as `failing`. An
access token that runs out in the middle of a batch is minted again once.

## Audit

Every token issuance appears under the integration in the account audit log. Every create, read, update and delete of a key
secret appears in `system.access.audit` with `service_name = 'unityCatalog'` and `action_name` `createSecret`, `getSecret`,
`updateSecret` or `deleteSecret`, the secret in `request_params['full_name']` and the principal in `user_identity.email`.
Only the app's service principal should ever touch a key. In a SQL warehouse (needs access to the system tables):

```sql
SELECT event_time, user_identity.email, action_name, request_params
FROM system.access.audit
WHERE service_name = 'unityCatalog'
  AND action_name IN ('createSecret', 'getSecret', 'updateSecret', 'deleteSecret')
  AND request_params['full_name'] LIKE '%.schedules_token_key_%'
  AND user_identity.email <> '<app service principal application id>'
```

Rows appear about 70 minutes after the event. `getSecret` is also logged for a read of a secret's metadata, so it cannot tell
a value read from a metadata read: treat any row from another principal as worth a look. Metastore admins
and holders of `MANAGE` cannot read a value but can grant themselves `READ SECRET`; that grant is itself audited, so alert on
any row this query returns. The admin card also counts "possible token reuse": an `invalid_grant` on a grant refreshed
less than one refresh lifetime ago. It cannot be told from a crash between the refresh and the commit, which the database
fence makes rare, so a spike, not a single event, is the signal.

## Incident runbook

One-off actions. Nothing here is routine.

1. **Suspected app compromise or key read** (an unexpected row in the audit query, or a spike in possible reuse):
   1. an administrator turns the envelope **off**;
   2. an account admin deletes the integration (`databricks account custom-app-integration delete <id>`): every refresh
      token is refused (`401 invalid_client`);
   3. an administrator selects **Rotate key now** on the admin card (`POST /api/admin/schedules/rotate-key`, audited before it
      acts), so the next key is a new one;
   4. an account admin runs `scripts/schedules-oauth.sh --account-profile <ACCOUNT_PROFILE> --recreate-integration <PROFILE>` (the new integration has a new
      client id, so every old grant is unusable by construction);
   5. an administrator turns the envelope **on**. Each user selects **Renew** once.
2. **One user's grant suspected:** an administrator deletes that owner's grant (the row goes). The platform token lives until
   its one-hour TTL, unless step 1.2 is run for everyone or the identity provider deactivates the user.
3. **A key read by someone else:** revoke that principal's access, then run step 1.
4. **The integration was deleted by mistake:** run step 1.4. Users **Renew** once.

**Rejected on purpose** (kept in the [threat model](security-threat-model.md#322-offline-schedules-the-offline-grant-edge)):
a client secret (cannot be rotated), a key in a secret scope (plaintext on the app's Environment page), a job or notebook
per user (code execution as the user), and any scope that writes files or runs jobs.

## Cleaning up leftover bridge jobs

The earlier design created one serverless bridge job per user. If any exist from an earlier build, they carry the tags
`ai_prism_app=<app name>` and `ai_prism_kind=schedule_bridge` and can be listed and deleted by tag (run as a workspace admin;
review the list first):

```bash
APP=ai-prism   # your app name (the ai_prism_app tag)
databricks jobs list --output json -p <PROFILE> \
  | jq -r --arg app "$APP" '.[] | select(.settings.tags.ai_prism_kind=="schedule_bridge" and .settings.tags.ai_prism_app==$app) | "\(.job_id)\t\(.creator_user_name)\t\(.settings.name)"'

# After reviewing the list, delete:
databricks jobs list --output json -p <PROFILE> \
  | jq -r --arg app "$APP" '.[] | select(.settings.tags.ai_prism_kind=="schedule_bridge" and .settings.tags.ai_prism_app==$app) | .job_id' \
  | xargs -I{} databricks jobs delete {} -p <PROFILE>
```

The script files stay in each user's `/Users/<user>/.ai-prism/`; users may delete them.

## The OAuth connection page, merged

This page replaces `oauth-connection.md`. The connection that page described (an integration for offline schedules and a
budget-usage notice) is now only the schedules integration above: a public client with nothing to rotate. The budget-usage
notice is not part of 2.0.0 and stays hidden. Without the integration the app works fully, and schedules show as
*not configured* (the tab is disabled, with a hover that says the administrator has not set them up).

## References

- [Security threat model](security-threat-model.md#322-offline-schedules-the-offline-grant-edge): the offline-grant edge and the rejected alternatives.
- [Onboarding and deployment](onboarding-deployment.md): the prerequisites and the one-time step.
- [Tags and cost attribution](tags.md): the tags of leftover bridge jobs.
- [Agents](agents.md): scheduled agents (a different feature: the platform scheduler, the app's service principal).
