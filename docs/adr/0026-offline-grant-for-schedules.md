# ADR 0026: Offline schedules use a per-user refresh token, with an exact scope allowlist

- **Status:** Accepted
- **Date:** 2026-12-16
- **Scope:** `shared/schedulesOauth.ts`, `server/scheduler/offlineGrant.ts`, `server/scheduler/grantDispatch.ts`,
  `server/routes/schedulesGrant.ts`, `server/db/scheduleGrants.ts`, `scripts/schedules-oauth.sh`

## Context

A scheduled task must run as the user while the user is offline, with no workspace page and no notebook for the user to
run. Databricks Apps have no offline identity (no refresh token, no offline access), and the earlier design (a serverless
bridge job per user, `CAN_MANAGE_RUN` for the app's service principal) needed an activation page and left code running
with the user's full rights.

## Decision

**One OAuth app integration per deployment, one encrypted refresh token per user who confirmed a schedule.** The user
authorizes once, in a self-closing window; each due slot mints a one-hour access token in memory and runs the turn through
the same path as `/api/chat`. No schedule runs as the app's service principal (ADR-0022 and D61 stand).

**The offline scopes are an exact allowlist**, a subset of the app's `user_api_scopes`, excluding every scope that can write
or run code (`all-apis`, `jobs*`, `workspace*`, `sandbox`, `apps`, `clusters*`, `pipelines*`, `files*`, `postgres`). It is
enforced in three places: the deploy script, a lint test over the two lists and the authorization callback.

## Consequences

- AI Prism now stores a credential (encrypted, owner-only under row-level security). The kill switch is the envelope, or
  deleting the integration (every refresh is then refused with `401 invalid_client`).
- Tools that need an excluded scope fail admission on a scheduled turn with a disclosed reason.
- The earlier bridge mechanism is superseded; its code is retired in a later change.
- Rejected: the bridge through jobs, sandbox or workspace scopes (code execution as the user); admin `run_as`; running on
  the user's next visit (does not run while offline).
