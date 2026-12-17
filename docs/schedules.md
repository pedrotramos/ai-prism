# Scheduled tasks

**English** · [Português (Brasil)](pt-BR/schedules.md) · [Español](es/schedules.md)

A scheduled task is a prompt that AI Prism runs for you at a time you choose (every Monday at 8:00, the 1st of each month).
The answer lands in a chat of yours, with an unread dot on **My schedules**. The turn runs **as you**: with your own
permissions on every table, tool and model, exactly as if you had typed the prompt while signed in.

This page explains how that works, what an administrator must know before turning it on, what the app can and cannot
do, what it costs, how to clean up, and how to fix each error code.

> **Status: off by default.** Set `SCHEDULES_ENABLED` to `'1'` in `app.yaml` (a commented line is there), redeploy, and
> let an administrator turn the envelope on in Settings. See [Turning it on](#turning-it-on-and-off).

## How it works

Databricks Apps only receive a user's identity while that user is in the browser. To run a turn later, as the user, with
no stored password or refresh token, AI Prism uses one small helper per person, called the **bridge**.

```mermaid
sequenceDiagram
    participant S as AI Prism (scheduler)
    participant J as Bridge job (runs as the user)
    participant A as AI Prism (/api/schedules/fire)
    S->>J: run-now (dispatch id) as the app service principal
    J->>J: exchange its own run credential for a token (the app's scopes, 1 h)
    J->>A: fire {dispatchId}, authenticated as the user
    A->>A: the turn runs as the user, in a new chat per schedule
```

1. **One bridge per user.** The first time a person turns scheduling on, they run an activation page once (see
   [Activation](#activation)). It creates **one serverless job in their own workspace home**, owned by them, running
   as them, with **no cron**, one concurrent run, a queue, no retries and no email notifications. A script,
   `bridge.py`, lives in `/Users/<you>/.ai-prism/`.
2. **Run-now.** At a due time, the app's service principal calls the Jobs `run-now` API on that one job with a single
   parameter, a dispatch id (a UUID). The id is the idempotency token, so a retry can never start a second run. If
   two schedules of the same person are due in the same minute, they share **one** dispatch (up to 5 runs).
3. **Fire.** The script exchanges its own run credential for a user token whose scopes are exactly the app's current
   scopes (never `all-apis`), then calls `POST /api/schedules/fire` on the app with the dispatch id. The app accepts
   only a dispatch of the caller's own, still `dispatched`, at most 30 minutes old.
4. **The turn runs as the user.** Each due schedule starts its own chat through the same turn path as `/api/chat`, with
   the user's identity, tools, admission checks and cost cap. The app never runs a scheduled turn with its own
   service-principal identity.
5. **Failures are visible.** If the bridge never fires, a watchdog at dispatch + 30 minutes records
   `bridge_run_failed`, and AI Prism shows it on the run (the platform sends no email).

With no cron on the job, **an idle or orphaned bridge costs nothing.** The scheduler itself reads the database only at
boot, at a due slot, in the watchdog, or piggybacked on a user request.

## Activation

Scheduling is opt-in per person.

1. The user opens **My schedules** (or saves a schedule from a chat card) and selects **Turn on**. The dialog opens the
   activation page in the workspace (a new tab). The link is built from `DATABRICKS_HOST` and
   the activation path. `deploy.sh` / `deploy.ps1` write that path (`<bundle files>/bundle/schedules/activate`) into
   `bundle/schedules/_app.json`, which is synced with the app and read by the server at boot; the `SCHEDULES_ACTIVATE_PATH`
   environment variable overrides it. If neither is present (for example after a bare `bundle deploy`) the dialog shows
   no link and the broken-state message (fail closed).
2. They run the page's cell(s) once. It needs **serverless notebooks** and **permission to create jobs**.
3. The page writes `bridge.py`, creates the job, grants the app's service principal `CAN_MANAGE_RUN` (nothing more),
   and registers the job with the app. The app reads the job as the service principal and refuses it unless it is
   exactly what activation makes (see the codes below).
4. The dialog polls (every 5 seconds, at most 5 minutes, only while open) and shows **active**.

A schedule saved before activation is stored paused (`paused_system('not_activated')`) and resumes on its own once the
bridge is verified.

**Deactivate:** the user runs the deactivation page (it deletes the job and the script) and selects **Turn off**; the
app deletes only its own record and pauses the person's schedules. The app cannot delete the job (it has no write verb).

## What the app service principal can and cannot do

| It can | It cannot |
|---|---|
| Start the user's bridge job (`run-now`) and read its state (`CAN_MANAGE_RUN`) | Edit the job's code, task, schedule, `run_as`, tags or permissions |
| Read the job's settings (`jobs/get`) to verify it every 24 h | Write `bridge.py` or anything in the user's home |
| Receive the user's `fire` call | Write the bundle's `schedules` folder (it holds **no** permission there) |

- **`CAN_MANAGE_RUN` only. Never widen that ACL.** `CAN_MANAGE` (or ownership) would let the app, or anyone holding that
  grant, swap the code that runs **as the user**. Users and administrators must never grant the app's service
  principal, or any other principal, more than `CAN_MANAGE_RUN` on a bridge job.
- The registration check refuses a bridge where the service principal holds more (`sp_permission_too_broad`).
- **No `workspace.workspace`, `jobs` or `all-apis`** in `user_api_scopes`, ever (a test fails the build). The app
  cannot create jobs as a user, nor write into a user's home.
- Nothing secret is stored: no new secret, nothing in Lakebase, nothing in job parameters except the dispatch id. No
  prompt or answer ever enters the job.

**Residual risk (design record, T2 facts).** `CAN_MANAGE_RUN` cannot read the job's permission list, so the app cannot
see ACL edits made *after* registration. Only the job owner or a workspace admin can make them (the service principal
cannot raise its own level). Three mitigations bound it: (1) the app re-reads the job settings at most every 24 h
and pauses the owner's schedules (`bridge_unverified`) if the task path, `run_as`, cron, trigger or tags changed; (2)
`bridge.py` runs as the owner and **reads its own job's ACL on every fire**, and refuses to fire (the run ends
FAILED) if the service principal holds more than `CAN_MANAGE_RUN` or another non-administrator can manage the job; (3)
the runaway brake of 1,200 fires / 24 h below. A widened ACL combined with an unchanged script is caught on the next fire; a
rewritten script is caught by the settings check within 24 h.

## Cost per fire

- **LLM:** lands on the user (`requester` = the user, with the app's usage context), in the usage ledger with kind
  `scheduled`. The per-run cost cap (`maxRunCostUsd`) and per-user budgets apply as in chat.
- **Bridge compute:** one serverless job run per **dispatch** (not per schedule): about **0.0035 DBU** per run in the
  design probe. *To be re-measured* with the real bridge on a workspace (the figure is replaced after the live
  measurement). Attribution: `system.billing.usage`, by `identity_metadata.run_as` and the job tags below.
- **Idle:** zero. There is no cron on the job.

## Limits and the admin envelope

- **One fire an hour per schedule, at most.** This is the product rule and a hard floor: a cadence (a preset, an interval or a cron) is
  refused with `frequency_too_high` when two consecutive fires, over the next 7 days, would be less than 60 minutes apart. The admin's
  minimum frequency can only raise it. There is **no total per user**: three hourly schedules are fine.
- **1,200 fires per 24 h per bridge** is a runaway brake, not a product limit (24 × the ceiling of 50 schedules per user): the script counts
  from the job's own run history, which the app cannot edit (`rate_limited`), so a compromised or buggy app cannot spam the bridge.
- **Per user:** a maximum number of schedules (envelope), one concurrent bridge run (queued), at most 5 runs per
  dispatch.
- **Envelope (admin, Settings):** on/off, maximum cost per run, maximum schedules per user, hourly floor. Turning the
  envelope off stops dispatches and database reads at slots; users see the disabled state. Admins can pause and
  resume a user's schedules; each action writes an audit row without content. The screen is **Settings → Agents →
  Scheduled tasks**. Turn schedules on or off **only there** (or through `PUT /api/admin/schedules/settings`): the
  on/off write and every claim and dispatch are serialised in the database, so no new run starts after the off is
  committed (a run already started finishes). A manual SQL `UPDATE` of the `schedules_enabled` setting bypasses that
  fence and can let a claim that was already in flight dispatch once more.
- **Degraded:** 3 or more consecutive `bridge_run_failed` across the workspace within 24 hours show the "Schedules are
  unstable" banner. A likely cause is blocked outbound access (see [Prerequisites](onboarding-deployment.md#1-prerequisites-5-min)).

## Turning it on and off

1. Prerequisites in the workspace: serverless jobs and serverless notebooks enabled; users allowed to create jobs (the
   default); users hold `CAN_USE` on the app; outbound access from serverless compute to `*.databricksapps.com` is not
   blocked by a serverless network policy (**not probed** on every workspace: without it every fire fails and the
   state becomes degraded).
2. Set `SCHEDULES_ENABLED` to `'1'` in `app.yaml` and redeploy. Deploy with `./deploy.sh` / `deploy.ps1` (they write the
   file the activation page reads and run the post-deploy configuration job).
3. An administrator turns the envelope on in **Settings → Agents → Scheduled tasks** (with `SCHEDULES_ENABLED` off nothing runs, whatever the envelope says).
4. **Rollback:** remove the line and redeploy the same build. The dispatcher stops, the tables stay, the bridge jobs go
   dormant (no cron, no cost).

**A bare `databricks bundle deploy` that skips the post-deploy configuration job** (`ai_prism_auto_config`) leaves the
`bundle/schedules` folder with its deployer-only permissions. That **fails closed**: users cannot open the activation
page, so they stay *not activated*, and the app still has no write access. Run the job (or use `deploy.sh`) to give
the `users` group `CAN_RUN` on the folder. The same step fails the deploy if the app service principal holds any
permission on that folder. A deploy that bypasses the scripts also skips `bundle/schedules/_app.json`, so the activation link
is missing too (the route returns `activateUrl: null`) until you deploy with the scripts or set `SCHEDULES_ACTIVATE_PATH`.

## Offboarding

- **Deactivated user:** the next `run-now` is refused ("not an active member"), the code is `owner_inactive`, and in
  one transaction **all** the person's schedules go to `paused_system('owner_inactive')`. The admin list shows them
  under "inactive". Nothing runs as the service principal.
- **User loses `CAN_USE` on the app:** the proxy refuses `fire` (403); the watchdog records `app_access_revoked` and
  pauses the same way.
- **User loses a data grant:** the tool fails inside the turn, as in chat.
- **Re-activated user:** the owner resumes the schedules (an administrator resumes `paused_admin` ones).
- **App deleted:** its service principal disappears, so nothing can trigger the jobs. They stay dormant at zero cost;
  clean them up with the snippet below.

## Tags and cleanup by tag

Every bridge job carries: `ai_prism_app=<app name>`, `ai_prism_kind=schedule_bridge`, `ai_prism_bridge_version=<N>`,
plus the bundle's resource tags ([tags](tags.md)). No email is in any tag (`run_as` already carries the identity).

List and delete the bridges of one installation (run as a workspace admin; review the list first):

```bash
APP=ai-prism   # your app name (the ai_prism_app tag)
databricks jobs list --output json -p <PROFILE> \
  | jq -r --arg app "$APP" '.[] | select(.settings.tags.ai_prism_kind=="schedule_bridge" and .settings.tags.ai_prism_app==$app) | "\(.job_id)\t\(.creator_user_name)\t\(.settings.name)"'

# After reviewing the list, delete:
databricks jobs list --output json -p <PROFILE> \
  | jq -r --arg app "$APP" '.[] | select(.settings.tags.ai_prism_kind=="schedule_bridge" and .settings.tags.ai_prism_app==$app) | .job_id' \
  | xargs -I{} databricks jobs delete {} -p <PROFILE>
```

The script files remain in each user's `/Users/<user>/.ai-prism/`; users may delete them.

## Troubleshooting

Every code below appears in the app (a banner with the fix, or on the run). "Re-activate" means: open **My schedules**
→ **Turn on** and run the page again.

### The consent page shows a garbled name and the authorization fails

An integration created by an older deploy has a name with a middle dot. The Databricks consent page shows it garbled and then refuses the authorization
(`Unexpected consent data received`), so no callback arrives. The deploy now names it in plain ASCII (`AI Prism - <app> - agendamentos`). A rerun of
`./deploy.sh --account-profile ...` recognizes the old one and warns, but does not replace it, because replacing it ends every stored authorization. Rerun with
`--recreate-integration` when you are ready: every user then authorizes again.

### Bridge codes (the registration and the 24 h check)

| Code | Meaning | Fix |
|---|---|---|
| `not_run_as_owner` | The job was created by, or runs as, someone other than the owner | Deactivate and activate again, as the owner |
| `sp_permission_too_broad` | The app service principal (or another non-admin) holds more than `CAN_MANAGE_RUN` | Remove the extra grant (never widen), then re-activate |
| `sp_permission_missing` | The app service principal cannot start the job (no `CAN_MANAGE_RUN`) | Re-activate; check the app's service principal was not removed |
| `script_outside_home` | The task's script is not a plain file in `/Users/<owner>/.ai-prism/` | Re-activate; do not edit the job's task |
| `script_outdated` | `bridge.py` is older than the app accepts | Re-activate to write the current script |
| `owner_inactive` | The owner is not an active workspace member | Re-activate the account, then resume the schedules |
| `bridge_missing` | The job no longer exists | Re-activate (the user may have deleted it) |
| `serverless_unavailable` | Serverless compute is not available to this user | An admin enables serverless jobs and notebooks |
| `bridge_unverified` | The job drifted from what activation makes (cron or trigger added, notifications, concurrency, queue, retries, tasks, tags) or the self-report is missing or malformed | Re-activate; do not edit the job |

### Dispatch codes (a due slot)

| Code | Meaning | Handling and fix |
|---|---|---|
| `bridge_missing` | `run-now` says the job does not exist | Schedules pause; re-activate |
| `bridge_unverified` | The pre-dispatch check failed | Schedules pause; re-activate |
| `owner_inactive` | "not an active member" | All the owner's schedules pause |
| `sp_permission_missing` | 403: the service principal lacks `CAN_MANAGE_RUN` | Re-activate |
| `sp_permission_denied` | 403 on `run_as` or a stricter rule | Re-activate; check workspace policies on service principals |
| `jobs_unavailable` | Jobs 5xx or network failure (transient) | Retried by the next tick within the grace period, then the run is `skipped` |
| `rate_limited` | Jobs 429 or concurrency limit (transient) | Same as above |
| `bridge_run_failed` | The run started but never fired within 30 minutes | Check the run in the job's page; usually blocked egress to `*.databricksapps.com`, an unavailable serverless pool, or a script error |

### Fire and storage/link codes

| Code (HTTP) | Where | Meaning |
|---|---|---|
| `feature_off` (200, field `capability`) | `GET /bridge` | `SCHEDULES_ENABLED` is not `'1'`: the read answers normally and the UI shows the disabled state |
| `schedules_disabled` (404) | `POST` / `DELETE /bridge`, `POST /fire` | `SCHEDULES_ENABLED` is not `'1'` |
| `internal_error` (500) | any `/api/schedules/*` | An unexpected failure while reading, registering, removing or firing; the server log has the cause. Try again, then check the database and the app log |
| `invalid_bridge` (400) | `POST /bridge` | Malformed registration body |
| `jobs_unavailable` (503) | `POST /bridge` | The app could not read the job (transient); try again |
| `invalid_dispatch` (400) | `POST /fire` | The id is not a UUID |
| `schedules_unavailable` (503) | `POST /fire` | The fire path is not wired in this process (database or runner unavailable) |
| `not_found` (404) | `POST /fire` | No such dispatch for the caller (not theirs, or unknown) |
| `not_dispatched` (409) | `POST /fire` | The dispatch is not in the `dispatched` state |
| `dispatch_expired` (410) | `POST /fire` | Older than 30 minutes; the run is `failed` |
| `activateUrl: null` | `GET /bridge` | `SCHEDULES_ACTIVATE_PATH` or `DATABRICKS_HOST` is missing: the dialog shows no link |
| `token_expired`, `turn_limit`, `turn_start_failed`, `turn_failed`, `no_turn_starter` | the run | The turn failed or could not start: the chat shows the error; `turn_limit` waits for a free slot. After the failure threshold the schedule pauses as `failing` |

A second `POST /fire` for the same dispatch is not an error: it answers 200 with `{status: 'already_started'}` and nothing runs twice.

Bridge script exit reasons (visible in the job run page): `bad_dispatch_id`, `bad_args`, `exchange_failed_<status>`,
`exchange_no_token`, `acl_unreadable`, `acl_too_broad`, `bad_scopes`, `bad_app_name`, `bad_app` (the app answered with an unexpected name or shape: check that `_app.json` and the
script match the deployed app, then re-activate), `rate_limited` (the 1,200 / 24 h brake). A run
that ends FAILED after its fire was received is not a failure of the schedule.

Activation page errors: `app_unavailable`, `app_unreachable_<status>`, `script_outdated`, `register_<status>`,
`unregister_failed`, `unregister_<status>`, or the bridge code the app returns.

## References

- [Security threat model](security-threat-model.md): the new edge, and the rejected alternatives.
- [Tags and cost attribution](tags.md): the three bridge tags.
- [Deployment](onboarding-deployment.md): the prerequisites.
- [Agents](agents.md): scheduled agents (a different feature: the platform scheduler, no bridge).
