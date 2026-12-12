### Added

- **Storage foundation for detached turns (migration 0039).** The `turn_runs` tables (one run per
  turn, at most one `running` per conversation, with a per-instance lease and a cancellation request) and
  `turn_events` (the turn's events in batches, to reconnect after reloading the tab) and the module
  `server/db/turnRuns.ts` (`createTurnRun`, `appendTurnEvents`, `finishTurnRun`, `requestCancel`,
  `activeTurnForSession`, `readTurnEvents`, `recoverExpired`). There is no route or executor yet: nothing changes for
  those who use the app. Each query is restricted to the owner (RLS with FORCE, two `aitr_*` policies in the InitPlan form,
  with no administrator read) and the user's token is never stored. Events follow a gapless sequence
  (a batch that does not start at `last_seq + 1` is refused with `TurnSeqError`; resending the same range with different events is also refused, without renewing the lease). If the process of a
  project member dies, the next person who opens a turn in that conversation recovers the expired lease in the
  same transaction (two `aitr_runs_recover*` policies, run metadata only, with the expiry measured on the server clock,
  never in a parameter that the app role can set; the events remain invisible).

### Deploy notes

- Migration 0039 only creates structure (DDL, idempotent); the rollback (`0039_turn_runs.down.sql`) removes the two
  tables without affecting conversations, because the events are transient.
