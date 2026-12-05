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
-- RLS: ENABLE + FORCE on both, one owner policy each (plus the two recover policies on turn_runs, see SHARED CHATS below) (prefix aitr_, so 0003's `aip\_%` drop loop never touches them), in the InitPlan form
--   owner_email = (SELECT NULLIF(current_setting('app.user_email', true), ''))
-- (the identity is read once per statement, not once per row). WITH CHECK also requires the parent row: a run only on a chat the caller can see,
-- an events row only under a run of the same owner. No admin policy: the admin view is metadata only (usage_ledger), never turn content.
--
-- SHARED CHATS (QA r1): RLS lets a project member who can see a project chat own a run on it, and the chat owner cannot see that run. If the member's
-- process dies, the run stays `running` until its lease lapses and the unique index would answer `busy` to everyone else in the chat for good. So two more
-- policies (no SECURITY DEFINER function: FORCE RLS binds the table owner too, and a definer function could not check that the caller sees the chat):
--   aitr_runs_recover_read  FOR SELECT  an EXPIRED `running` run of a chat the caller can see (the chat_sessions subquery runs under the caller's own RLS),
--                                       or one already ended by that recovery (`interrupted` / turn_interrupted): Postgres also checks the NEW row of an
--                                       UPDATE against the SELECT policies, so the result of the recovery has to be readable by it
--   aitr_runs_recover       FOR UPDATE  an expired `running` run of such a chat; the new row must be `interrupted` / turn_interrupted with finished_at set
-- Only run METADATA of a dead run (id, owner, route, times, status) becomes visible to the people who see the chat. turn_events keeps the owner-only policy, so the member's events stay
-- invisible to the chat owner, and a live run is never visible or touchable. "Expired" is the database clock, or the transaction-local app.turn_now
-- (set by the db module only when a test injects time). A guard trigger refuses any change of id, owner_email, session_id, instance_id, route, run_as and
-- started_at, so the recover policy cannot hand a run to another owner. createTurnRun calls it in its own transaction, before the insert.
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

DROP POLICY IF EXISTS aitr_runs_recover_read ON ai_prism.turn_runs;
CREATE POLICY aitr_runs_recover_read ON ai_prism.turn_runs FOR SELECT
  USING (
    (
      (status = 'running' AND lease_expires_at < COALESCE(NULLIF(current_setting('app.turn_now', true), '')::timestamptz, now()))
      OR (status = 'interrupted' AND error_code = 'turn_interrupted')
    )
    AND EXISTS (SELECT 1 FROM ai_prism.chat_sessions s WHERE s.id = turn_runs.session_id)
  );

DROP POLICY IF EXISTS aitr_runs_recover ON ai_prism.turn_runs;
CREATE POLICY aitr_runs_recover ON ai_prism.turn_runs FOR UPDATE
  USING (
    status = 'running'
    AND lease_expires_at < COALESCE(NULLIF(current_setting('app.turn_now', true), '')::timestamptz, now())
    AND EXISTS (SELECT 1 FROM ai_prism.chat_sessions s WHERE s.id = turn_runs.session_id)
  )
  WITH CHECK (status = 'interrupted' AND error_code = 'turn_interrupted' AND finished_at IS NOT NULL);

CREATE OR REPLACE FUNCTION ai_prism.aitr_runs_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = ai_prism, pg_temp AS $fn$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.owner_email IS DISTINCT FROM OLD.owner_email OR NEW.session_id IS DISTINCT FROM OLD.session_id
     OR NEW.instance_id IS DISTINCT FROM OLD.instance_id OR NEW.route IS DISTINCT FROM OLD.route OR NEW.run_as IS DISTINCT FROM OLD.run_as
     OR NEW.started_at IS DISTINCT FROM OLD.started_at THEN
    RAISE EXCEPTION 'turn_runs: identity columns are immutable' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION ai_prism.aitr_runs_guard() FROM PUBLIC;
DROP TRIGGER IF EXISTS aitr_runs_guard ON ai_prism.turn_runs;
CREATE TRIGGER aitr_runs_guard BEFORE UPDATE ON ai_prism.turn_runs FOR EACH ROW EXECUTE FUNCTION ai_prism.aitr_runs_guard();

ALTER TABLE ai_prism.turn_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_prism.turn_runs FORCE ROW LEVEL SECURITY;
ALTER TABLE ai_prism.turn_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_prism.turn_events FORCE ROW LEVEL SECURITY;
