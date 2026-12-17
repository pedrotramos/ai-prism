# ADR 0027: A public OAuth client, and a token key ring in Unity Catalog secrets rotated by the app

- **Status:** Accepted
- **Date:** 2026-12-16
- **Scope:** `server/tokenKeyStore.ts`, `server/ucSecrets.ts`, `server/scheduler/keyRotation.ts`,
  `server/db/scheduleTokenKeys.ts`, `scripts/schedules-oauth.sh`

## Context

The requirement is zero recurring operations after the one-time deploy: no secret rotation, no key rotation, no script
re-run, and no key in a workspace secret scope. A confidential integration has a client secret that cannot be rotated in
place (the platform has no rotate call; a new secret means a new integration and every user authorizing again), and the
service-principal secret policy suggests it may expire. A workspace secret scope puts the value in plaintext on the app's
Environment page.

## Decision

1. **The integration is a public client** (`confidential: false`, PKCE S256, single-use refresh tokens, a 90-day sliding
   refresh lifetime inside a 365-day authorization, the platform maximum, which single-use tokens require; Renew restarts it). There is no client secret. Changing the client type later means recreating the
   integration, and every user authorizes again.
2. **The token key ring lives in Unity Catalog secrets**, named `<catalog>.<schema>.schedules_token_key_k<N>`, owned by the
   app's service principal, which creates `k1`, creates `k(N+1)` when the primary is older than 90 days and deletes `kN`
   when no row carries it or 97 days after its successor. A database advisory lock chooses one rotating replica; the database
   holds key ids and dates only. The one-time grant is `USE CATALOG`, `USE SCHEMA` and `CREATE SECRET`.
3. **The deploy picks the backend and the app never switches on its own** (the key-store ladder, in
   [schedules.md](../schedules.md#the-one-time-deploy-step)): Unity Catalog secrets wherever `CREATE SECRET` can be granted;
   on a metastore on privilege model 1.0, a workspace secret scope the app creates itself, whose ACL must be exactly the app
   service principal with `MANAGE` (otherwise `key_store_exposed`, and no key is created); any other grant failure leaves
   schedules disabled. A recorded `uc` is never downgraded without the operator's `--key-store`. Every key row records its
   backend and address, and a backend switch is one forced rotation. On the scope backend every workspace admin can read the
   key without a grant; that is audited, accepted for old metastores and shown on the admin card.

## Consequences

- A decrypted refresh token works on its own until it is used once or lapses (RFC 9700 §2.2.2 accepts this for rotating
  public-client refresh tokens). Compensating controls are in the [threat model](../security-threat-model.md#322-offline-schedules-the-offline-grant-edge).
- Reads of a key are audited in `system.access.audit` (`getSecret`).
- Assumptions about the platform that were not probed live are isolated in `shared/schedulesOauth.ts` and `server/ucSecrets.ts`.
