### Added

- **Share conversations and artifacts as a copy (snapshot), server side (migration `0027_shares`).**
  Whoever created a conversation or an artifact can share it with people or groups in the workspace
  as a frozen copy, always read-only, with a 22-character link. Routes: `POST /api/shares` (confirms
  the data sources with `acknowledgedSources`, expiry from 1 to `sharing.maxExpiryDays`, default
  30 days), `GET /api/shares/preview`, `GET /api/shares` (`direction=out|in`),
  `GET /api/shares/:token` (a single 404 for a link that does not exist, is expired, is revoked,
  belongs to someone who is not a recipient, or with the mode off), `PATCH` (expiry) and `DELETE`
  (revoke, idempotent) for the owner only, list, add and remove recipients (only the owner changes a
  copy; leaving is always allowed), `POST /api/shares/:token/fork` ("Fazer
  minha cópia": a new
  conversation for the recipient, with their own artifacts and without the raw tool results) and
  `GET /api/shares/:token/images/:imageId` (only images that are in the copy). Raw tool results are
  only included when the owner opts in and the policy is `sharing.toolPayloads = 'owner_choice'`,
  and never those of another person; reasoning, old variants, row counts and workspace links are not
  included. Live mode stays off: creating with `mode: "live"` returns 403 `sharing_disabled` (and 409
  `use_project_membership` on a project conversation); the database policies for it already exist,
  but return no rows. In the database: tables `shares` and `share_recipients`, set-shaped functions
  (ADR 0016), `aips_recipient_role_guard` (a copy only has `view` recipients), the artifact deletion
  lock (only the conversation owner deletes) that already comes from 0026, and the retention sweep
  deletes the share 7 days after it expires or is revoked. `share.*` audit (counts and types only).
  Threat model (TB10) in EN, pt-BR and es.

### Deploy notes

- **Migration `0027_shares` (DDL, no data).** Rollback: `node scripts/migrate.mjs down --to 26` undoes
  only 0027 and **deletes all shares and snapshots**; `--to 19` undoes every migration above 19,
  from newest to oldest (see the runbook in `docs/operations.md`).
