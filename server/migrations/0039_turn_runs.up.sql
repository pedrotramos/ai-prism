-- 0039_turn_runs (v2-scope runner-t1, design-runner.md §4.3): the storage under a DETACHED turn, one that keeps running when the tab is reloaded or closed
-- and whose answer is saved. This file only adds structure: no route and no runner read or write it yet (runner-t2).
--
-- turn_runs    one row per run of a turn. At most ONE running row per chat (turn_runs_one_active, a partial unique index): the loser of a race gets
--              'busy' from the db module, across processes. instance_id names the process that holds the run and lease_expires_at is its lease,
--              renewed by every event flush; a run whose lease lapsed is moved to 'interrupted' by recoverExpired (lazily, never auto re-run).
--              error_code is a CODE (^[a-z_]{1,48}$), never a message. The user's token is NOT stored here or anywhere else (memory only).
-- turn_events  the replayable event stream of a run, in batches: [seq_from, seq_to] and the events as a JSON array, so a re-attach after a reload
--              reads `seq > N` in order. owner_email is denormalized so the policy needs no join. Deleted with its run (ON DELETE CASCADE) and,
--              later, by the hourly retention sweep once the run ended more than an hour ago.
--
-- RLS: ENABLE + FORCE on both, one owner policy each (prefix aitr_, so 0003's `aip\_%` drop loop never touches them), in the InitPlan form
--   owner_email = (SELECT NULLIF(current_setting('app.user_email', true), ''))
-- (the identity is read once per statement, not once per row). WITH CHECK also requires the parent row: a run only on a chat the caller can see,
-- an events row only under a run of the same owner. No admin policy: the admin view is metadata only (usage_ledger), never turn content.
--
-- DDL only (after 0003 a migration never touches rows), idempotent (IF NOT EXISTS, drop + create policy). Down: 0039_turn_runs.down.sql.

CREATE TABLE IF NOT EXISTS ai_prism.turn_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_email TEXT NOT NULL,
  session_id BIGINT NOT NULL REFERENCES ai_prism.chat_sessions(id) ON DELETE CASCADE,
  route TEXT NOT NULL CHECK (route IN ('chat', 'continue', 'regenerate', 'schedule')),
  run_as TEXT NOT NULL CHECK (run_as IN ('user', 'app_sp')),
  status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'succeeded', 'failed', 'cancelled', 'interrupted')),
  error_code TEXT CHECK (error_code ~ '^[a-z_]{1,48}$'),
  instance_id TEXT NOT NULL,
  lease_expires_at TIMESTAMPTZ NOT NULL,
  cancel_requested_at TIMESTAMPTZ,
  last_seq INTEGER NOT NULL DEFAULT 0,
  message_id BIGINT,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS turn_runs_one_active ON ai_prism.turn_runs (session_id) WHERE status = 'running';
CREATE INDEX IF NOT EXISTS turn_runs_owner_active ON ai_prism.turn_runs (owner_email) WHERE status = 'running';
CREATE INDEX IF NOT EXISTS turn_runs_session ON ai_prism.turn_runs (session_id, started_at DESC);
CREATE INDEX IF NOT EXISTS turn_runs_finished ON ai_prism.turn_runs (finished_at) WHERE finished_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS ai_prism.turn_events (
  run_id UUID NOT NULL REFERENCES ai_prism.turn_runs(id) ON DELETE CASCADE,
  owner_email TEXT NOT NULL,
  seq_from INTEGER NOT NULL,
  seq_to INTEGER NOT NULL CHECK (seq_to >= seq_from),
  events JSONB NOT NULL CHECK (jsonb_typeof(events) = 'array'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (run_id, seq_from)
);

DROP POLICY IF EXISTS aitr_runs_owner ON ai_prism.turn_runs;
CREATE POLICY aitr_runs_owner ON ai_prism.turn_runs FOR ALL
  USING (owner_email = (SELECT NULLIF(current_setting('app.user_email', true), '')))
  WITH CHECK (
    owner_email = (SELECT NULLIF(current_setting('app.user_email', true), ''))
    AND EXISTS (SELECT 1 FROM ai_prism.chat_sessions s WHERE s.id = turn_runs.session_id)
  );

DROP POLICY IF EXISTS aitr_events_owner ON ai_prism.turn_events;
CREATE POLICY aitr_events_owner ON ai_prism.turn_events FOR ALL
  USING (owner_email = (SELECT NULLIF(current_setting('app.user_email', true), '')))
  WITH CHECK (
    owner_email = (SELECT NULLIF(current_setting('app.user_email', true), ''))
    AND EXISTS (SELECT 1 FROM ai_prism.turn_runs r WHERE r.id = turn_events.run_id AND r.owner_email = turn_events.owner_email)
  );

ALTER TABLE ai_prism.turn_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_prism.turn_runs FORCE ROW LEVEL SECURITY;
ALTER TABLE ai_prism.turn_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_prism.turn_events FORCE ROW LEVEL SECURITY;
