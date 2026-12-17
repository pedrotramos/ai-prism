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
2. **Where the app keeps its token keys: the key-store ladder.** The deploy decides, once, and writes the answer as plain
   values in the `schedules-oauth` block of `app.yaml` (`SCHEDULES_KEY_STORE`, and when needed `SCHEDULES_KEY_SCHEMA`,
   `SCHEDULES_KEY_SCOPE`, `SCHEDULES_KEY_STORE_REASON`; none is a secret). The app never switches by itself and never probes
   (`scripts/schedules-oauth.sh:8-27`, `server/keyStores.ts:246-264`). The rungs, in order:
   1. **`uc` (the default).** The script grants the app's service principal, on the app's schema, what it needs to own its
      key secrets in Unity Catalog (it succeeds when the deployer owns the schema; otherwise a schema owner runs these once):

      ```sql
      GRANT USE CATALOG ON CATALOG <catalog> TO `<app service principal application id>`;
      GRANT USE SCHEMA, CREATE SECRET ON SCHEMA <catalog>.<schema> TO `<app service principal application id>`;
      ```

      Nobody else gets `READ SECRET`. The app owns what it creates, so it can read, update and delete its own key secrets.
   2. **`uc` on an owned schema (off by default).** Only when rung 1 fails because the metastore is on privilege model 1.0
      (`CREATE SECRET` is "not applicable"), and only with `SCHEDULES_OWNED_SCHEMA_RUNG=1`: the script creates
      `<catalog>.ai_prism_keys`, makes the app's service principal its owner (an owner may create secrets without that
      privilege) and writes `SCHEDULES_KEY_SCHEMA=ai_prism_keys`. It stays off until it has been proven live
      (`scripts/schedules-oauth.sh:98-101,266-287`).
   3. **`secret_scope`.** Only when rung 1 fails for that same privilege-model reason and rung 2 is off or fails. The app's
      service principal **creates the workspace secret scope itself**, named `aiprism-<app name>-schedule-keys`, and the
      deploy grants nothing. Before it ever creates a key, the app reads the scope's ACL and requires it to be **exactly
      `{app service principal: MANAGE}`** (`server/scheduler/keyRotation.ts:7-8,144-148`). Granting scope ACLs needs a Premium
      workspace or above; on a workspace that cannot, the check fails closed (see [the states](#the-admin-card-and-its-key-store-states)).
   4. **Disabled.** Any other failure to grant (for example a deployer who does not own the schema) leaves schedules
      **disabled**: the secret scope is for old metastores, not a way to hide a permission problem you can fix.

   **The check is one line.** The script prints `==> key store: <backend> (<ref>), reason: <reason>`: for example
   `key store: uc (<catalog>.<schema>)`, or `key store: secret_scope (aiprism-<app>-schedule-keys), reason: privilege_model_1_0`.
   `<reason>` is `privilege_model_1_0` or `operator` and is absent on the plain `uc` default
   (`scripts/schedules-oauth.sh:370-375`). Read that line after every deploy.

   **A recorded `uc` is never downgraded.** If `app.yaml` already records `uc` (rung 1, or an operator's choice), a later
   deploy that sees "not applicable" does not move it to a secret scope: it leaves schedules disabled and says so.
   The only way from `uc` to `secret_scope` is the operator flag `./deploy.sh --account-profile <ACCOUNT_PROFILE>
   --key-store secret_scope <PROFILE>` (an incident tool; `--key-store uc` is the opposite override; both skip
   detection and are shown as reason `operator`). `scripts/schedules-oauth.sh:344-350,358-361`, `deploy.sh:45-49`.

   **What "disabled" means and how to fix it.** `app.yaml` has no key-store values, schedules show as *not configured*, and
   the script prints a warning with the cause and the command to rerun. The integration still exists. Fix the cause (give the
   app's service principal the grants above, or have the schema owner run them), then rerun
   `scripts/schedules-oauth.sh --account-profile <ACCOUNT_PROFILE> --app <app name> <PROFILE>` and redeploy. A metastore that
   is later upgraded needs nothing special: the next deploy moves the keys by one forced rotation into the configured store,
   and the old keys retire by themselves.

   **On a first deploy, one pass is enough:** the account step runs right after the auto-config (which creates the catalog and
   schema) and before the app is published (`deploy.sh:531-533`).

**Without an account admin**, `deploy.sh` still completes and prints one line with the command an account admin runs
(`./deploy.sh --account-profile <ACCOUNT_PROFILE> --schedules-oauth-only <PROFILE>`). Until then schedules show as
*not configured*: the tab is disabled with a hover that says the administrator has not set them up.

**Check:** the `key store:` line above, and Settings → Administrators, which shows the integration (public, client id,
policy), the key ring and a **Verify** button (`POST /api/admin/oauth-connection/verify`, one deliberately invalid call,
never changes anything).

**Before you remove the last app admin, check that the first key exists.** On the first deploy the key `k1` is created by the
rotation leader, and the leader only runs after the first request has applied migration 0057. Look in the app log for the line
`key rotation: created k1` (`server/scheduler/keyRotation.ts:280`). Until it appears the card says the key ring is not created
yet. A fix that creates it at boot is open as pull request #393; until it is merged, do not leave the app without an admin
before you have seen that line.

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
- **The encryption key rings itself.** The refresh tokens are encrypted with a key that lives in the configured key store
  (see [the ladder](#the-one-time-deploy-step)): by default **Unity Catalog secrets**, named
  `<catalog>.<schema>.schedules_token_key_k<N>`; on a privilege-model-1.0 metastore, a workspace secret scope the app
  created (`<scope>/schedules_token_key_k<N>_<12 hex>`, a new name for every key, because writing to a scope overwrites).
  Never in an environment variable, a file or the database (`server/keyStores.ts:1-12`).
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
- **Many users:** for a workspace with many users, raise `AGENTS_MAX_CONCURRENT_RUNS` (default 2, maximum 20) so runs that
  all fall at the top of the hour do not queue for minutes.
- **Envelope (admin, Settings → Agents → Scheduled tasks):** on/off, maximum cost per run, maximum schedules per user, hourly
  floor. Turning it off stops claims at once, and while it is off **no new use of a user credential starts for any reason**: no runs, no keep-alive mints, no boot self-check (key-ring rotation may continue; it holds no user token). Grants keep ageing meanwhile: turning it on resumes the keep-alive on the next existing database wake, and a grant that passes its 90-day refresh window while the envelope was off needs its owner to **Renew**. Turn schedules on or off only
  there (or `PUT /api/admin/schedules/settings`): the write and every claim are serialised in the database, so no new run
  starts after the off is committed. A manual SQL `UPDATE` of `schedules_enabled` bypasses that fence. **What "off" guarantees.** Every refresh (a slot, a keep-alive,
  a retry) and every authorization-code exchange reads the persisted switch from the database immediately before it presents a
  user credential, and starting an authorization reads it too. Off presents nothing and answers `admin_off`; a token that comes
  back after the switch went off is dropped (`server/scheduler/offlineGrant.ts:432,540`, `server/routes/schedulesGrant.ts:193,241`).
  The accepted bound: a call already past its gate may still go out, so **at most one call in flight per flow (the scheduled
  refresh, and the authorization callback) per user per replica, so at most two**, within one database round trip plus the
  token endpoint's 10-second timeout.
- **Never run the engine locally against a shared database.** The engine, the keep-alive and the key rotation start only
  inside the deployment of record (`DATABRICKS_APP_NAME`, checked against `SCHEDULES_APP_NAME` when set), or with
  `SCHEDULES_ENGINE_LOCAL=1` on a database whose `app_settings` marks it non-production
  (`server/scheduler/engineGuard.ts:1-23`, PR #380). A local process on the shared database would present real users' refresh
  tokens, which can destroy them. **A point-in-time restore or a branch copy of the database ends every grant** (the copy
  holds spent refresh tokens of a single-use family): after one, every user selects **Renew** once.
- **Cost.** Zero job compute: there is no job, notebook or cluster. The LLM cost lands on the user (`requester` is the
  user, with the app's usage context) in the usage ledger with kind `scheduled`, and the user's budgets apply.

## Turning it on and off

1. Prerequisites: a key store the deploy could set up (Unity Catalog secrets, or the secret scope of an old metastore; see [the ladder](#the-one-time-deploy-step) and [the card states](#the-admin-card-and-its-key-store-states)),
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

## The admin card and its key-store states

Settings → Administrators shows, for schedules: the integration line (public client, client id), the key-ring line (primary
key, created, next rotation, last result; or "not created yet"), the incident-only **Rotate key now** button and a link to
how to audit key use (`client/src/components/OauthConnectionAdminCard.tsx:195-234`). Behind it the admin view
(`GET /api/admin/oauth-connection`, `schedules` block, `server/scheduler/schedulesAdminView.ts:8-47`) carries a `keyStore`
status and a `keyRingState`, never a key, a value or an address of one:

| Field | Value | Meaning and what to do |
|---|---|---|
| `keyStore.backend`, `.location` | `uc` + `<catalog>.<schema>`, or `secret_scope` + the scope name | where **new** keys go (the deploy's choice) |
| `keyStore.reason` | `privilege_model_1_0`, `operator` or none | why: the metastore is on privilege model 1.0 (so the secret scope), or an operator forced it with `--key-store`; none on the default `uc` |
| `keyStore.draining` | a number | keys still read from another place after a backend switch. Nothing to do: they retire by themselves |
| `keyStore.warnings` | `key_store_exposed` | the secret scope can be read by others: its ACL is not exactly `{app service principal: MANAGE}` (an extra entry, or the name was taken by someone else). **No new key is created and nothing new is sealed; stored grants keep decrypting.** The extra principals are listed in `exposedPrincipals`. The app never removes someone else's ACL: an administrator removes the extra entry once, and the warning clears on the next rotation check |
| `keyStore.warnings` | `old_key_unreadable` | a recorded key could not be read (`unreadable` lists the key ids). Only the grants sealed with it are affected, and show `key_unavailable` until it is readable |
| `keyRingState` | `ok` | the key ring is loaded |
| `keyRingState` | `key_unavailable` | the key store could not be reached and nothing is cached: transient, retried; never the user's fault |
| `keyRingState` | `uc_secrets_unavailable` | the app is not allowed to use Unity Catalog secrets, so **schedules are disabled**. The card says: "UC secrets are unavailable for the app, so schedules are disabled. Give the app's service principal CREATE SECRET on its schema (run the deploy again with the account profile), or use a metastore that has UC secrets." On a 1.0 metastore the deploy chooses the secret scope itself, so you should only see this when rung 1 failed for another reason |
| `keyRingState` | `key_store_unavailable` | the same for the secret scope (no scope, not allowed, or an unreadable value): disabled until the deploy is rerun and the cause fixed |
| `keyRingState` | `not_configured` | the key-store settings are missing or malformed (`key_store_misconfigured`): fails closed. Rerun the deploy |

**Who can read the key.** With `uc`, only the app's service principal (the owner); metastore admins and `MANAGE` holders cannot
read a value but can grant themselves `READ SECRET`, which is audited. With `secret_scope`, the app's service principal **and
every workspace admin** can read the scope without any grant (the platform gives workspace admins `MANAGE` on every scope), and
anyone a `MANAGE` holder adds. Such reads are audited, not prevented. That is the accepted cost of the secret-scope rung on a
privilege-model-1.0 metastore.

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
secret appears in `system.access.audit`. With the `uc` key store, `service_name = 'unityCatalog'` and `action_name`
`createSecret`, `getSecret`, `updateSecret` or `deleteSecret`, the secret in `request_params['full_name']` and the principal in
`user_identity.email`. Only the app's service principal should ever touch a key. In a SQL warehouse (needs access to the system
tables):

```sql
SELECT event_time, user_identity.email, action_name, request_params
FROM system.access.audit
WHERE service_name = 'unityCatalog'
  AND action_name IN ('createSecret', 'getSecret', 'updateSecret', 'deleteSecret')
  AND request_params['full_name'] LIKE '%.schedules_token_key_%'
  AND user_identity.email <> '<app service principal application id>'
```

With the `secret_scope` key store the service is `secrets` and the scope is in `request_params['scope']` (the key in
`request_params['key']`); `getSecret`, `putAcl` and `deleteScope` are the ones to watch:

```sql
SELECT event_time, user_identity.email, action_name, request_params
FROM system.access.audit
WHERE service_name = 'secrets'
  AND action_name IN ('getSecret', 'putAcl', 'deleteScope')
  AND request_params['scope'] = '<scope>'
  AND user_identity.email <> '<app service principal application id>'
```

An unexpected `getSecret`: run step 1 of the [runbook](#incident-runbook). An unexpected `putAcl`: remove that ACL entry (the
card then clears `key_store_exposed`). Every workspace admin can read this scope without a grant, so a `getSecret` by an admin
is expected to be possible and is exactly what this query shows. Rows appear about 70 minutes after the event. `getSecret` is also logged for a read of a secret's metadata, so it cannot tell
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
