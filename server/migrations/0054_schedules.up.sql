-- 0054_schedules (v2-scope sched-t1, design-schedules-jobs.md §5.3 and §14): the tables under scheduled tasks that run AS THE USER through the user's
-- bridge job. This file adds structure and policies only: no route, no dispatcher and no job call reads or writes it yet (sched-t2, sched-t3).
--
--   schedules           one row per schedule: cadence (AgentSchedule JSON, presets + tz), the admin-visible metadata and the counters. The text the user
--                       typed (name, prompt, language) is NOT here: an admin may read this table, so content lives in schedule_contents.
--   schedule_contents   name, prompt, language. Owner-only: no admin and no scheduler policy, so no role but the owner can read it.
--   schedule_dispatches one row per bridge run-now: ONE per owner per slot instant, at most 5 runs in it. Its id is the run-now idempotency token
--                       and the only job parameter. Status claimed (row exists, run-now not yet issued) | dispatched | fired | failed | expired.
--   schedule_runs       one row per (schedule, slot): UNIQUE (schedule_id, slot_at) is the backstop of the claim's advisory lock. dispatch_id is a
--                       DEFERRABLE foreign key, so the claim inserts the runs and their dispatch in one transaction in either order.
--   schedule_bridges    one row per owner: the user's bridge job (job_id, script version, verification state). Owner ALL; the scheduler identity reads it.
--
-- Who may do what (FORCE ROW LEVEL SECURITY on all five, policies prefixed aisc_; the user is app.user_email, an admin also needs app.is_admin = 'on'
-- AND a user, the SCHEDULER identity is no user AND app.scheduler = 'on', set only by server/db/agentScheduler.ts):
--   schedules           owner ALL | admin read + admin pause (guard trigger: status, pause columns, next_run_at only) | scheduler read (every status: an
--                       UPDATE's new row must also pass the SELECT policy, and active -> paused_system changes the status) + update (guard trigger: counters, next_run_at and
--                       active -> paused_system only; on a schedule that is not active, run counters and cost only, so a run that finishes after a pause is
--                       still counted and the scheduler can never resume anything)
--   schedule_contents   owner ALL. Nothing else.
--   schedule_runs       owner select + update (the fire and the finish run as the owner) | scheduler select / insert / update
--   schedule_dispatches owner select + update | scheduler select / insert / update. No admin policy.
--   schedule_bridges    owner ALL | scheduler select (it needs job_id and state to dispatch)
-- DDL only (after 0003 a migration never writes rows). Idempotent. Down: 0054_schedules.down.sql.

CREATE TABLE IF NOT EXISTS ai_prism.schedules (
  id BIGSERIAL PRIMARY KEY,
  owner_email TEXT NOT NULL,
  cadence JSONB NOT NULL CHECK (jsonb_typeof(cadence) = 'object'),
  frequency TEXT GENERATED ALWAYS AS (cadence ->> 'freq') STORED,
  model TEXT,
  tools TEXT[] NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused_user', 'paused_admin', 'paused_system')),
  paused_reason TEXT CHECK (char_length(paused_reason) <= 500),
  paused_at TIMESTAMPTZ,
  disabled_reason TEXT CHECK (disabled_reason ~ '^[a-z_]{1,48}$'),
  next_run_at TIMESTAMPTZ,
  last_run_at TIMESTAMPTZ,
  last_run_status TEXT,
  last_run_session_id BIGINT,
  last_accessed_at TIMESTAMPTZ,
  run_count INTEGER NOT NULL DEFAULT 0,
  total_cost_usd NUMERIC(14, 6) NOT NULL DEFAULT 0,
  priced_runs INTEGER NOT NULL DEFAULT 0,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT schedules_paused_complete CHECK ((status = 'active') = (paused_at IS NULL))
);
CREATE INDEX IF NOT EXISTS schedules_owner ON ai_prism.schedules (owner_email);
CREATE INDEX IF NOT EXISTS schedules_due ON ai_prism.schedules (next_run_at) WHERE status = 'active';

CREATE TABLE IF NOT EXISTS ai_prism.schedule_contents (
  schedule_id BIGINT PRIMARY KEY REFERENCES ai_prism.schedules (id) ON DELETE CASCADE,
  owner_email TEXT NOT NULL,
  name TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  prompt TEXT NOT NULL CHECK (char_length(prompt) BETWEEN 1 AND 4000),
  language TEXT CHECK (language IN ('pt', 'en', 'es'))
);

CREATE TABLE IF NOT EXISTS ai_prism.schedule_dispatches (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_email TEXT NOT NULL,
  job_run_id BIGINT,
  status TEXT NOT NULL DEFAULT 'claimed' CHECK (status IN ('claimed', 'dispatched', 'fired', 'failed', 'expired')),
  claimed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  dispatched_at TIMESTAMPTZ,
  fired_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS schedule_dispatches_owner ON ai_prism.schedule_dispatches (owner_email, claimed_at DESC);

CREATE TABLE IF NOT EXISTS ai_prism.schedule_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  schedule_id BIGINT NOT NULL REFERENCES ai_prism.schedules (id) ON DELETE CASCADE,
  owner_email TEXT NOT NULL,
  dispatch_id UUID REFERENCES ai_prism.schedule_dispatches (id) ON DELETE SET NULL DEFERRABLE INITIALLY DEFERRED,
  trigger TEXT NOT NULL DEFAULT 'schedule' CHECK (trigger IN ('schedule', 'manual')),
  slot_at TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('claimed', 'dispatched', 'running', 'succeeded', 'failed', 'skipped')),
  error_code TEXT CHECK (error_code ~ '^[a-z_]{1,48}$'),
  turn_run_id UUID, -- a soft reference to turn_runs (no foreign key: 0039's down file must stay droppable, and the sweep deletes ended turn runs after 30 days)
  session_id BIGINT REFERENCES ai_prism.chat_sessions (id) ON DELETE SET NULL,
  cost_usd NUMERIC(12, 6),
  unpriced BOOLEAN NOT NULL DEFAULT false,
  claimed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  dispatched_at TIMESTAMPTZ,
  fired_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ,
  opened_at TIMESTAMPTZ,
  CONSTRAINT schedule_runs_slot UNIQUE (schedule_id, slot_at)
);
CREATE UNIQUE INDEX IF NOT EXISTS schedule_runs_active ON ai_prism.schedule_runs (schedule_id) WHERE status IN ('claimed', 'dispatched', 'running');
CREATE INDEX IF NOT EXISTS schedule_runs_dispatch ON ai_prism.schedule_runs (dispatch_id) WHERE dispatch_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS schedule_runs_session ON ai_prism.schedule_runs (session_id) WHERE session_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS ai_prism.schedule_bridges (
  owner_email TEXT PRIMARY KEY,
  job_id BIGINT NOT NULL,
  script_version INTEGER NOT NULL DEFAULT 1,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'active', 'broken')),
  code TEXT CHECK (code ~ '^[a-z_]{1,48}$'),
  verified_at TIMESTAMPTZ,
  registered_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---- the guard (BEFORE INSERT OR UPDATE on schedules). SECURITY INVOKER: it only reads the transaction's settings ----
CREATE OR REPLACE FUNCTION ai_prism.aisc_schedules_guard() RETURNS trigger
  LANGUAGE plpgsql
  AS $fn$
DECLARE
  me text := NULLIF(current_setting('app.user_email', true), '');
  adm boolean := coalesce(current_setting('app.is_admin', true), '') = 'on';
  sch boolean := coalesce(current_setting('app.scheduler', true), '') = 'on' AND NULLIF(current_setting('app.user_email', true), '') IS NULL;
  sched_cols constant text[] := ARRAY['next_run_at', 'last_run_at', 'last_run_status', 'last_run_session_id', 'run_count', 'total_cost_usd',
    'priced_runs', 'consecutive_failures', 'status', 'disabled_reason', 'paused_at', 'paused_reason', 'updated_at'];
  -- all a scheduler may change on a schedule that is NOT active (paused by the owner, an admin or the system after the claim): what a finished run adds up
  book_cols constant text[] := ARRAY['last_run_at', 'last_run_status', 'last_run_session_id', 'run_count', 'total_cost_usd',
    'priced_runs', 'consecutive_failures', 'updated_at'];
  admin_cols constant text[] := ARRAY['status', 'paused_reason', 'paused_at', 'next_run_at', 'updated_at'];
  old_j jsonb;
  new_j jsonb;
BEGIN
  IF TG_OP = 'INSERT' THEN
    -- an admin pause is the admin's act: nobody inserts a row already paused by one
    IF NEW.status = 'paused_admin' AND NOT adm THEN
      RAISE EXCEPTION 'schedules_guard: only an admin pauses as admin' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  old_j := to_jsonb(OLD) - 'frequency';
  new_j := to_jsonb(NEW) - 'frequency';

  -- the scheduler identity: bookkeeping, and active -> paused_system, nothing else
  IF sch THEN
    -- a schedule that is no longer active (a run finishing after its owner, an admin or the system paused it): the run's counters and cost still add up, but the
    -- pause, its reason and the slot are not the scheduler's to touch, so it can never resume a schedule
    IF OLD.status <> 'active' THEN
      IF (new_j - book_cols) IS DISTINCT FROM (old_j - book_cols) THEN
        RAISE EXCEPTION 'schedules_guard: the scheduler may only add up a finished run on a paused schedule' USING ERRCODE = '42501';
      END IF;
      RETURN NEW;
    END IF;
    IF (new_j - sched_cols) IS DISTINCT FROM (old_j - sched_cols) THEN
      RAISE EXCEPTION 'schedules_guard: the scheduler may change run bookkeeping only' USING ERRCODE = '42501';
    END IF;
    IF NEW.status IS DISTINCT FROM OLD.status AND NOT (OLD.status = 'active' AND NEW.status = 'paused_system') THEN
      RAISE EXCEPTION 'schedules_guard: the scheduler may only pause a schedule as the system' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  -- an admin acting on someone else's schedule: the pause columns and next_run_at, nothing else
  IF adm AND OLD.owner_email IS DISTINCT FROM me THEN
    IF (new_j - admin_cols) IS DISTINCT FROM (old_j - admin_cols) THEN
      RAISE EXCEPTION 'schedules_guard: an admin may pause and resume only' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  -- the owner: an admin pause is not hers to clear, and she cannot make one
  IF NEW.status IS DISTINCT FROM OLD.status AND (OLD.status = 'paused_admin' OR NEW.status = 'paused_admin') AND NOT adm THEN
    RAISE EXCEPTION 'schedules_guard: admin_paused' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$fn$;

DROP TRIGGER IF EXISTS aisc_schedules_guard ON ai_prism.schedules;
CREATE TRIGGER aisc_schedules_guard BEFORE INSERT OR UPDATE ON ai_prism.schedules
  FOR EACH ROW EXECUTE FUNCTION ai_prism.aisc_schedules_guard();

-- ---- row-level security ----
ALTER TABLE ai_prism.schedules ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_prism.schedules FORCE ROW LEVEL SECURITY;
ALTER TABLE ai_prism.schedule_contents ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_prism.schedule_contents FORCE ROW LEVEL SECURITY;
ALTER TABLE ai_prism.schedule_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_prism.schedule_runs FORCE ROW LEVEL SECURITY;
ALTER TABLE ai_prism.schedule_dispatches ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_prism.schedule_dispatches FORCE ROW LEVEL SECURITY;
ALTER TABLE ai_prism.schedule_bridges ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_prism.schedule_bridges FORCE ROW LEVEL SECURITY;

DO $up$
DECLARE
  me constant text := '(SELECT NULLIF(current_setting(''app.user_email'', true), ''''))';
  admin constant text := '(coalesce(current_setting(''app.is_admin'', true), '''') = ''on'' AND (SELECT NULLIF(current_setting(''app.user_email'', true), '''')) IS NOT NULL)';
  sched constant text := '(coalesce(current_setting(''app.scheduler'', true), '''') = ''on'' AND (SELECT NULLIF(current_setting(''app.user_email'', true), '''')) IS NULL)';
BEGIN
  -- schedules
  EXECUTE 'DROP POLICY IF EXISTS aisc_owner ON ai_prism.schedules';
  EXECUTE format('CREATE POLICY aisc_owner ON ai_prism.schedules FOR ALL USING (owner_email = %s) WITH CHECK (owner_email = %s)', me, me);
  EXECUTE 'DROP POLICY IF EXISTS aisc_admin_read ON ai_prism.schedules';
  EXECUTE format('CREATE POLICY aisc_admin_read ON ai_prism.schedules FOR SELECT USING (%s)', admin);
  EXECUTE 'DROP POLICY IF EXISTS aisc_admin_pause ON ai_prism.schedules';
  EXECUTE format('CREATE POLICY aisc_admin_pause ON ai_prism.schedules FOR UPDATE USING (%s) WITH CHECK (%s)', admin, admin);
  EXECUTE 'DROP POLICY IF EXISTS aisc_sched_read ON ai_prism.schedules';
  EXECUTE format('CREATE POLICY aisc_sched_read ON ai_prism.schedules FOR SELECT USING (%s)', sched);
  EXECUTE 'DROP POLICY IF EXISTS aisc_sched_update ON ai_prism.schedules';
  EXECUTE format('CREATE POLICY aisc_sched_update ON ai_prism.schedules FOR UPDATE USING (%s) WITH CHECK (%s)', sched, sched);

  -- schedule_contents: the owner and nobody else (no admin, no scheduler policy)
  EXECUTE 'DROP POLICY IF EXISTS aisc_contents_owner ON ai_prism.schedule_contents';
  EXECUTE format('CREATE POLICY aisc_contents_owner ON ai_prism.schedule_contents FOR ALL USING (owner_email = %s) WITH CHECK (owner_email = %s)', me, me);

  -- schedule_runs
  EXECUTE 'DROP POLICY IF EXISTS aisc_runs_owner_select ON ai_prism.schedule_runs';
  EXECUTE format('CREATE POLICY aisc_runs_owner_select ON ai_prism.schedule_runs FOR SELECT USING (owner_email = %s)', me);
  EXECUTE 'DROP POLICY IF EXISTS aisc_runs_owner_update ON ai_prism.schedule_runs';
  EXECUTE format('CREATE POLICY aisc_runs_owner_update ON ai_prism.schedule_runs FOR UPDATE USING (owner_email = %s) WITH CHECK (owner_email = %s)', me, me);
  EXECUTE 'DROP POLICY IF EXISTS aisc_runs_sched_select ON ai_prism.schedule_runs';
  EXECUTE format('CREATE POLICY aisc_runs_sched_select ON ai_prism.schedule_runs FOR SELECT USING (%s)', sched);
  EXECUTE 'DROP POLICY IF EXISTS aisc_runs_sched_insert ON ai_prism.schedule_runs';
  EXECUTE format('CREATE POLICY aisc_runs_sched_insert ON ai_prism.schedule_runs FOR INSERT WITH CHECK (%s AND EXISTS (SELECT 1 FROM ai_prism.schedules s WHERE s.id = schedule_runs.schedule_id AND s.owner_email = schedule_runs.owner_email))', sched);
  EXECUTE 'DROP POLICY IF EXISTS aisc_runs_sched_update ON ai_prism.schedule_runs';
  EXECUTE format('CREATE POLICY aisc_runs_sched_update ON ai_prism.schedule_runs FOR UPDATE USING (%s) WITH CHECK (%s)', sched, sched);

  -- schedule_dispatches (no admin policy)
  EXECUTE 'DROP POLICY IF EXISTS aisc_disp_owner_select ON ai_prism.schedule_dispatches';
  EXECUTE format('CREATE POLICY aisc_disp_owner_select ON ai_prism.schedule_dispatches FOR SELECT USING (owner_email = %s)', me);
  EXECUTE 'DROP POLICY IF EXISTS aisc_disp_owner_update ON ai_prism.schedule_dispatches';
  EXECUTE format('CREATE POLICY aisc_disp_owner_update ON ai_prism.schedule_dispatches FOR UPDATE USING (owner_email = %s) WITH CHECK (owner_email = %s)', me, me);
  EXECUTE 'DROP POLICY IF EXISTS aisc_disp_sched_select ON ai_prism.schedule_dispatches';
  EXECUTE format('CREATE POLICY aisc_disp_sched_select ON ai_prism.schedule_dispatches FOR SELECT USING (%s)', sched);
  EXECUTE 'DROP POLICY IF EXISTS aisc_disp_sched_insert ON ai_prism.schedule_dispatches';
  EXECUTE format('CREATE POLICY aisc_disp_sched_insert ON ai_prism.schedule_dispatches FOR INSERT WITH CHECK (%s)', sched);
  EXECUTE 'DROP POLICY IF EXISTS aisc_disp_sched_update ON ai_prism.schedule_dispatches';
  EXECUTE format('CREATE POLICY aisc_disp_sched_update ON ai_prism.schedule_dispatches FOR UPDATE USING (%s) WITH CHECK (%s)', sched, sched);

  -- schedule_bridges: the owner; the scheduler reads (the claim selects job_id and state only)
  EXECUTE 'DROP POLICY IF EXISTS aisc_bridges_owner ON ai_prism.schedule_bridges';
  EXECUTE format('CREATE POLICY aisc_bridges_owner ON ai_prism.schedule_bridges FOR ALL USING (owner_email = %s) WITH CHECK (owner_email = %s)', me, me);
  EXECUTE 'DROP POLICY IF EXISTS aisc_bridges_sched_read ON ai_prism.schedule_bridges';
  EXECUTE format('CREATE POLICY aisc_bridges_sched_read ON ai_prism.schedule_bridges FOR SELECT USING (%s)', sched);
END
$up$;
