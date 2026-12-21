-- 0062_user_events (F5, design-2-1 §4.6): the per-user event outbox behind GET /api/events.
--
--   user_event_heads  one row per user: last_seq, the per-user counter. A producer bumps it with INSERT ... ON CONFLICT DO UPDATE, which takes the row lock, so one user's
--                     producers are serialized and seq order = commit order: a reader's cursor can never skip a row that commits late (a global bigserial could).
--   user_events       (user_email, seq) -> kind + payload (ids and statuses only, never chat content or titles) + created_at. Written in the producer's own transaction.
--
-- Who may do what (ENABLE + FORCE ROW LEVEL SECURITY on both; policies prefixed aiue_; "me" is the InitPlan form of app.user_email):
--   the owner               reads her own events and heads; inserts her own events; bumps her own head. No UPDATE or DELETE of an event (no policy: 0 rows).
--   the scheduler identity  (no user, app.scheduler = 'on', server/db/agentScheduler.ts) inserts events and bumps heads for agent-run producers.
--   the maintenance identity (no user, app.maintenance = 'on', server/retention.ts) reads and deletes events: the retention sweep (7 days, newest 500 per user).
--   a definer function      aip_user_event_heads(emails) reads heads for ANY user (policy: current_user <> session_user, the aipo_definer_read pattern of 0046/0047): the
--                           poller of an instance asks, in ONE call, which of the users it serves moved. It returns (e-mail, seq) for the e-mails asked and nothing else.
-- DDL only. Idempotent. Down: 0062_user_events.down.sql.

CREATE TABLE IF NOT EXISTS ai_prism.user_event_heads (
  user_email TEXT PRIMARY KEY,
  last_seq BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS ai_prism.user_events (
  user_email TEXT NOT NULL,
  seq BIGINT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('schedule_run_finished', 'agent_run_finished', 'turn_finished')),
  payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_email, seq)
);
CREATE INDEX IF NOT EXISTS idx_user_events_created ON ai_prism.user_events (created_at);

ALTER TABLE ai_prism.user_event_heads ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_prism.user_event_heads FORCE ROW LEVEL SECURITY;
ALTER TABLE ai_prism.user_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_prism.user_events FORCE ROW LEVEL SECURITY;

DO $up$
DECLARE
  me constant text := '(SELECT NULLIF(current_setting(''app.user_email'', true), ''''))';
  sched constant text := '(coalesce(current_setting(''app.scheduler'', true), '''') = ''on'' AND (SELECT NULLIF(current_setting(''app.user_email'', true), '''')) IS NULL)';
  maint constant text := '(coalesce(current_setting(''app.maintenance'', true), '''') = ''on'' AND (SELECT NULLIF(current_setting(''app.user_email'', true), '''')) IS NULL)';
BEGIN
  EXECUTE 'DROP POLICY IF EXISTS aiue_heads_owner ON ai_prism.user_event_heads';
  EXECUTE format('CREATE POLICY aiue_heads_owner ON ai_prism.user_event_heads FOR ALL USING (user_email = %s) WITH CHECK (user_email = %s)', me, me);
  EXECUTE 'DROP POLICY IF EXISTS aiue_heads_sched ON ai_prism.user_event_heads';
  EXECUTE format('CREATE POLICY aiue_heads_sched ON ai_prism.user_event_heads FOR ALL USING (%s) WITH CHECK (%s)', sched, sched);
  EXECUTE 'DROP POLICY IF EXISTS aiue_heads_definer_read ON ai_prism.user_event_heads';
  EXECUTE 'CREATE POLICY aiue_heads_definer_read ON ai_prism.user_event_heads FOR SELECT USING (current_user <> session_user)';

  EXECUTE 'DROP POLICY IF EXISTS aiue_events_read ON ai_prism.user_events';
  EXECUTE format('CREATE POLICY aiue_events_read ON ai_prism.user_events FOR SELECT USING (user_email = %s)', me);
  EXECUTE 'DROP POLICY IF EXISTS aiue_events_insert ON ai_prism.user_events';
  EXECUTE format('CREATE POLICY aiue_events_insert ON ai_prism.user_events FOR INSERT WITH CHECK (user_email = %s)', me);
  EXECUTE 'DROP POLICY IF EXISTS aiue_events_sched_insert ON ai_prism.user_events';
  EXECUTE format('CREATE POLICY aiue_events_sched_insert ON ai_prism.user_events FOR INSERT WITH CHECK (%s)', sched);
  EXECUTE 'DROP POLICY IF EXISTS aiue_events_maint_read ON ai_prism.user_events';
  EXECUTE format('CREATE POLICY aiue_events_maint_read ON ai_prism.user_events FOR SELECT USING (%s)', maint);
  EXECUTE 'DROP POLICY IF EXISTS aiue_events_maint_delete ON ai_prism.user_events';
  EXECUTE format('CREATE POLICY aiue_events_maint_delete ON ai_prism.user_events FOR DELETE USING (%s)', maint);
END
$up$;

CREATE OR REPLACE FUNCTION ai_prism.aip_user_event_heads(emails text[]) RETURNS TABLE (user_email text, last_seq bigint)
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = ai_prism, pg_temp
  AS $fn$
  SELECT h.user_email, h.last_seq FROM ai_prism.user_event_heads h WHERE h.user_email = ANY (emails)
$fn$;

-- A definer function reads every user's head, so PUBLIC must not execute it. The app role is not known here: its EXECUTE comes from the grants step that follows every
-- migration run (server/db/grants.ts applyAppGrants), like the DML on the tables. The migration-running owner keeps it (it owns the function).
REVOKE ALL ON FUNCTION ai_prism.aip_user_event_heads(text[]) FROM PUBLIC;
