-- 0041_schedules (v2-scope runner-t4, design-runner.md §4.3 + D.5/D.6 + D60.4): user schedules inside an admin envelope, claimed by the ADR-0018 engine.
--
-- schedules          the METADATA of a schedule: owner, cadence, tools snapshot, status, counters. Deliberately NO name, prompt or language: those live in
--                    schedule_contents, which only the owner can read (D48: the admin may pause a schedule but never sees what a user asked for).
-- schedule_contents  name / prompt / language, owner `ALL` policy and NOTHING else: no admin policy, no scheduler policy. One role serves every user, so a
--                    column grant cannot tell an admin from a user; a table split is the boundary a test can prove. The scheduler claims on `schedules` and the
--                    run reads the contents only as the owner.
-- schedule_runs      one row per attempted occurrence (a slot, a manual run, or a run that waits for the owner: `awaiting_user`).
--                    run_as: 'user_obo' (the owner's own token, on a visit) or 'user_offline' (a stored grant, T9); NULL until a run starts. D61: NO schedule run ever
--                    uses the app's service principal, for anything (model, data, web search): what a schedule does is tied to its user (LLM spend, data access).
--                    fallback_reason: why a due slot did not run on time (the FeatureReason values + tool_not_offline).
--
-- Every due slot becomes ONE `awaiting_user` run (the previous one becomes skipped/not_opened) and runs only when its owner opens the app (catch-up, with her own
-- token) or, in T9, on a stored grant. needs_user_identity stays as metadata computed from the tool set (company_data / personal_credential tools).
--
-- GUARD TRIGGERS (BEFORE INSERT OR UPDATE, SECURITY INVOKER: they only read the transaction's settings and the parent row under the caller's own RLS)
--   aisc_schedules_guard
--     scheduler identity  only next_run_at, last_run_*, run_count, total_cost_usd, priced_runs, consecutive_failures, status (active|paused -> disabled only)
--                         and disabled_reason; never needs_user_identity, cadence or tools
--     admin, other's row  only status (active -> paused by 'admin', or an ADMIN pause -> active), paused_*, next_run_at and updated_at
--     owner               cannot clear or edit an admin pause, and cannot claim `paused_by = 'admin'`
--   aisc_runs_guard
--     user_offline        always rejected here (T9 replaces this branch with its grant check; until then nothing can run as a stored grant)
--     run_as              only the owner's own transaction sets it (never the scheduler, never an admin)
--     entering `running`  only as user_obo, by the owner, in her own transaction: the scheduler can never move a run to running (D61)
--
-- RLS (prefix aisc_, so 0003's `aip\_%` drop loop never touches them; ENABLE + FORCE), 14 policies:
--   schedules (5)       aisc_owner ALL; aisc_admin_read SELECT and aisc_admin_pause UPDATE (admin flag + an identity); aisc_sched_read SELECT and
--                       aisc_sched_update UPDATE (scheduler identity: no user, app.scheduler = 'on')
--   schedule_runs (7)   aisc_runs_owner_select; aisc_runs_owner_insert (a manual, queued run of an own active schedule); aisc_runs_owner_update;
--                       aisc_runs_admin_read; aisc_runs_sched_select; aisc_runs_sched_insert (the schedule's own owner); aisc_runs_sched_update
--   schedule_contents (1) aisc_contents_owner ALL, owner only
--   admin_audit (1)     aisc_sched_audit: the scheduler writes 'system' rows of kind schedule.run.* and nothing else
--
-- Every identity is read through NULLIF(..., ''), the owner test in the InitPlan form.
-- DDL only, idempotent. Down: 0041_schedules.down.sql (destructive for schedule history: the documented rollback is the envelope switch off plus a redeploy).

CREATE TABLE IF NOT EXISTS ai_prism.schedules (
  id BIGSERIAL PRIMARY KEY,
  owner_email TEXT NOT NULL,
  cadence JSONB NOT NULL CHECK (jsonb_typeof(cadence) = 'object'),
  frequency TEXT GENERATED ALWAYS AS (cadence->>'freq') STORED,
  model TEXT,
  tools TEXT[] NOT NULL DEFAULT '{}',
  needs_user_identity BOOLEAN NOT NULL DEFAULT false,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'disabled')),
  paused_by TEXT CHECK (paused_by IN ('owner', 'admin')),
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
  CONSTRAINT schedules_paused_complete CHECK ((status = 'paused') = (paused_by IS NOT NULL AND paused_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS schedules_owner ON ai_prism.schedules (owner_email);
CREATE INDEX IF NOT EXISTS schedules_due ON ai_prism.schedules (next_run_at) WHERE status = 'active';

CREATE TABLE IF NOT EXISTS ai_prism.schedule_contents (
  schedule_id BIGINT PRIMARY KEY REFERENCES ai_prism.schedules(id) ON DELETE CASCADE,
  owner_email TEXT NOT NULL,
  name TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  prompt TEXT NOT NULL CHECK (char_length(prompt) BETWEEN 1 AND 4000),
  language TEXT CHECK (language IN ('pt', 'en', 'es'))
);

CREATE TABLE IF NOT EXISTS ai_prism.schedule_runs (
  id BIGSERIAL PRIMARY KEY,
  schedule_id BIGINT NOT NULL REFERENCES ai_prism.schedules(id) ON DELETE CASCADE,
  owner_email TEXT NOT NULL,
  trigger TEXT NOT NULL CHECK (trigger IN ('schedule', 'manual')),
  slot_at TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'awaiting_user', 'succeeded', 'failed', 'cancelled', 'skipped')),
  run_as TEXT CHECK (run_as IN ('user_obo', 'user_offline')),
  fallback_reason TEXT CHECK (fallback_reason IN ('unsupported', 'disabled', 'feature_off', 'not_configured', 'unreachable', 'not_consented', 'refused', 'scope_missing', 'tool_not_offline')),
  error_code TEXT CHECK (error_code ~ '^[a-z_]{1,48}$'),
  lease_owner TEXT,
  lease_expires_at TIMESTAMPTZ,
  turn_run_id UUID REFERENCES ai_prism.turn_runs(id) ON DELETE SET NULL,
  session_id BIGINT REFERENCES ai_prism.chat_sessions(id) ON DELETE SET NULL,
  message_id BIGINT,
  cost_usd NUMERIC(12, 6),
  unpriced BOOLEAN NOT NULL DEFAULT false,
  tool_names TEXT[] NOT NULL DEFAULT '{}',
  opened_at TIMESTAMPTZ,
  started_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT schedule_runs_running_has_user CHECK (status <> 'running' OR run_as IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS schedule_runs_slot ON ai_prism.schedule_runs (schedule_id, slot_at) WHERE trigger = 'schedule';
CREATE UNIQUE INDEX IF NOT EXISTS schedule_runs_active ON ai_prism.schedule_runs (schedule_id) WHERE status IN ('queued', 'running', 'awaiting_user');
CREATE INDEX IF NOT EXISTS schedule_runs_lease ON ai_prism.schedule_runs (lease_expires_at) WHERE status = 'running';
CREATE INDEX IF NOT EXISTS schedule_runs_session ON ai_prism.schedule_runs (session_id) WHERE session_id IS NOT NULL;

-- ---- guards ------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION ai_prism.aisc_schedules_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = ai_prism, pg_temp AS $fn$
DECLARE
  me text := NULLIF(current_setting('app.user_email', true), '');
  adm boolean := coalesce(current_setting('app.is_admin', true), '') = 'on';
  sch boolean := coalesce(current_setting('app.scheduler', true), '') = 'on';
  sched_cols constant text[] := ARRAY['next_run_at', 'last_run_at', 'last_run_status', 'last_run_session_id', 'run_count', 'total_cost_usd',
    'priced_runs', 'consecutive_failures', 'status', 'disabled_reason'];
  admin_cols constant text[] := ARRAY['status', 'paused_by', 'paused_reason', 'paused_at', 'next_run_at', 'updated_at'];
  old_j jsonb;
  new_j jsonb;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.paused_by = 'admin' AND NOT adm THEN
      RAISE EXCEPTION 'schedules_guard: only an admin pauses as admin' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  -- `frequency` is a STORED generated column: Postgres computes it AFTER the BEFORE triggers, so NEW.frequency here is not the final value. It follows cadence.
  old_j := to_jsonb(OLD) - 'frequency';
  new_j := to_jsonb(NEW) - 'frequency';

  IF sch THEN
    IF (new_j - sched_cols) IS DISTINCT FROM (old_j - sched_cols) THEN
      RAISE EXCEPTION 'schedules_guard: the scheduler may change run bookkeeping only' USING ERRCODE = '42501';
    END IF;
    IF NEW.status IS DISTINCT FROM OLD.status AND NOT (OLD.status IN ('active', 'paused') AND NEW.status = 'disabled') THEN
      RAISE EXCEPTION 'schedules_guard: the scheduler may only disable a schedule' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  -- an admin acting on someone else's schedule: the pause switch and nothing else (never the name, the prompt or the tools)
  IF adm AND OLD.owner_email IS DISTINCT FROM me THEN
    IF (new_j - admin_cols) IS DISTINCT FROM (old_j - admin_cols) THEN
      RAISE EXCEPTION 'schedules_guard: an admin may pause or resume only' USING ERRCODE = '42501';
    END IF;
    IF NEW.status IS DISTINCT FROM OLD.status AND NOT (
         (OLD.status = 'active' AND NEW.status = 'paused' AND NEW.paused_by = 'admin')
      OR (OLD.status = 'paused' AND OLD.paused_by = 'admin' AND NEW.status = 'active')
    ) THEN
      RAISE EXCEPTION 'schedules_guard: an admin pauses an active schedule or resumes an admin pause' USING ERRCODE = '42501';
    END IF;
    IF NEW.status = OLD.status AND (NEW.paused_by IS DISTINCT FROM OLD.paused_by OR NEW.paused_reason IS DISTINCT FROM OLD.paused_reason OR NEW.paused_at IS DISTINCT FROM OLD.paused_at) THEN
      RAISE EXCEPTION 'schedules_guard: an admin changes the pause with the status' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  -- the owner: an admin pause is not hers to lift, and she cannot forge one
  IF NOT adm THEN
    IF OLD.status = 'paused' AND OLD.paused_by = 'admin'
       AND (NEW.status IS DISTINCT FROM OLD.status OR NEW.paused_by IS DISTINCT FROM OLD.paused_by
            OR NEW.paused_reason IS DISTINCT FROM OLD.paused_reason OR NEW.paused_at IS DISTINCT FROM OLD.paused_at) THEN
      RAISE EXCEPTION 'schedules_guard: an admin pause is lifted by an admin' USING ERRCODE = '42501';
    END IF;
    IF NEW.paused_by = 'admin' AND OLD.paused_by IS DISTINCT FROM 'admin' THEN
      RAISE EXCEPTION 'schedules_guard: only an admin pauses as admin' USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION ai_prism.aisc_schedules_guard() FROM PUBLIC;
DROP TRIGGER IF EXISTS aisc_schedules_guard ON ai_prism.schedules;
CREATE TRIGGER aisc_schedules_guard BEFORE INSERT OR UPDATE ON ai_prism.schedules FOR EACH ROW EXECUTE FUNCTION ai_prism.aisc_schedules_guard();

CREATE OR REPLACE FUNCTION ai_prism.aisc_runs_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = ai_prism, pg_temp AS $fn$
DECLARE
  me text := NULLIF(current_setting('app.user_email', true), '');
  sch boolean := coalesce(current_setting('app.scheduler', true), '') = 'on';
BEGIN
  -- T4 ships this branch as "always reject": a stored grant (T9) is the only thing that may ever replace it
  IF NEW.run_as = 'user_offline' THEN
    RAISE EXCEPTION 'schedule_runs_guard: an offline run needs a stored grant (not available)' USING ERRCODE = '42501';
  END IF;
  -- D61: nothing runs as the app. A run identity is the owner's, in her own transaction
  IF NEW.run_as IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.run_as IS DISTINCT FROM OLD.run_as) AND (sch OR me IS DISTINCT FROM NEW.owner_email) THEN
    RAISE EXCEPTION 'schedule_runs_guard: only the owner runs as herself' USING ERRCODE = '42501';
  END IF;
  IF NEW.status = 'running' AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM 'running') THEN
    IF NEW.run_as IS DISTINCT FROM 'user_obo' OR sch OR me IS NULL OR me IS DISTINCT FROM NEW.owner_email THEN
      RAISE EXCEPTION 'schedule_runs_guard: a schedule run starts only as its owner, with her own token' USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION ai_prism.aisc_runs_guard() FROM PUBLIC;
DROP TRIGGER IF EXISTS aisc_runs_guard ON ai_prism.schedule_runs;
CREATE TRIGGER aisc_runs_guard BEFORE INSERT OR UPDATE ON ai_prism.schedule_runs FOR EACH ROW EXECUTE FUNCTION ai_prism.aisc_runs_guard();

-- ---- row-level security ------------------------------------------------------------

ALTER TABLE ai_prism.schedules ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_prism.schedules FORCE ROW LEVEL SECURITY;
ALTER TABLE ai_prism.schedule_contents ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_prism.schedule_contents FORCE ROW LEVEL SECURITY;
ALTER TABLE ai_prism.schedule_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_prism.schedule_runs FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS aisc_owner ON ai_prism.schedules;
CREATE POLICY aisc_owner ON ai_prism.schedules FOR ALL
  USING (owner_email = (SELECT NULLIF(current_setting('app.user_email', true), '')))
  WITH CHECK (owner_email = (SELECT NULLIF(current_setting('app.user_email', true), '')));

DROP POLICY IF EXISTS aisc_admin_read ON ai_prism.schedules;
CREATE POLICY aisc_admin_read ON ai_prism.schedules FOR SELECT
  USING (coalesce(current_setting('app.is_admin', true), '') = 'on' AND (SELECT NULLIF(current_setting('app.user_email', true), '')) IS NOT NULL);

DROP POLICY IF EXISTS aisc_admin_pause ON ai_prism.schedules;
CREATE POLICY aisc_admin_pause ON ai_prism.schedules FOR UPDATE
  USING (coalesce(current_setting('app.is_admin', true), '') = 'on' AND (SELECT NULLIF(current_setting('app.user_email', true), '')) IS NOT NULL)
  WITH CHECK (coalesce(current_setting('app.is_admin', true), '') = 'on' AND (SELECT NULLIF(current_setting('app.user_email', true), '')) IS NOT NULL);

DROP POLICY IF EXISTS aisc_sched_read ON ai_prism.schedules;
CREATE POLICY aisc_sched_read ON ai_prism.schedules FOR SELECT
  USING (coalesce(current_setting('app.scheduler', true), '') = 'on' AND (SELECT NULLIF(current_setting('app.user_email', true), '')) IS NULL);

DROP POLICY IF EXISTS aisc_sched_update ON ai_prism.schedules;
CREATE POLICY aisc_sched_update ON ai_prism.schedules FOR UPDATE
  USING (coalesce(current_setting('app.scheduler', true), '') = 'on' AND (SELECT NULLIF(current_setting('app.user_email', true), '')) IS NULL
         AND status IN ('active', 'paused'))
  WITH CHECK (coalesce(current_setting('app.scheduler', true), '') = 'on' AND (SELECT NULLIF(current_setting('app.user_email', true), '')) IS NULL
              AND status IN ('active', 'paused', 'disabled'));

DROP POLICY IF EXISTS aisc_contents_owner ON ai_prism.schedule_contents;
CREATE POLICY aisc_contents_owner ON ai_prism.schedule_contents FOR ALL
  USING (owner_email = (SELECT NULLIF(current_setting('app.user_email', true), '')))
  WITH CHECK (
    owner_email = (SELECT NULLIF(current_setting('app.user_email', true), ''))
    AND EXISTS (SELECT 1 FROM ai_prism.schedules s WHERE s.id = schedule_contents.schedule_id AND s.owner_email = schedule_contents.owner_email)
  );

DROP POLICY IF EXISTS aisc_runs_owner_select ON ai_prism.schedule_runs;
CREATE POLICY aisc_runs_owner_select ON ai_prism.schedule_runs FOR SELECT
  USING (owner_email = (SELECT NULLIF(current_setting('app.user_email', true), '')));

DROP POLICY IF EXISTS aisc_runs_owner_insert ON ai_prism.schedule_runs;
CREATE POLICY aisc_runs_owner_insert ON ai_prism.schedule_runs FOR INSERT
  WITH CHECK (
    owner_email = (SELECT NULLIF(current_setting('app.user_email', true), ''))
    AND trigger = 'manual' AND status = 'queued'
    AND EXISTS (SELECT 1 FROM ai_prism.schedules s WHERE s.id = schedule_runs.schedule_id AND s.owner_email = schedule_runs.owner_email AND s.status = 'active')
  );

DROP POLICY IF EXISTS aisc_runs_owner_update ON ai_prism.schedule_runs;
CREATE POLICY aisc_runs_owner_update ON ai_prism.schedule_runs FOR UPDATE
  USING (owner_email = (SELECT NULLIF(current_setting('app.user_email', true), '')))
  WITH CHECK (
    owner_email = (SELECT NULLIF(current_setting('app.user_email', true), ''))
    AND (session_id IS NULL OR EXISTS (SELECT 1 FROM ai_prism.chat_sessions s WHERE s.id = schedule_runs.session_id))
  );

DROP POLICY IF EXISTS aisc_runs_admin_read ON ai_prism.schedule_runs;
CREATE POLICY aisc_runs_admin_read ON ai_prism.schedule_runs FOR SELECT
  USING (coalesce(current_setting('app.is_admin', true), '') = 'on' AND (SELECT NULLIF(current_setting('app.user_email', true), '')) IS NOT NULL);

DROP POLICY IF EXISTS aisc_runs_sched_select ON ai_prism.schedule_runs;
CREATE POLICY aisc_runs_sched_select ON ai_prism.schedule_runs FOR SELECT
  USING (coalesce(current_setting('app.scheduler', true), '') = 'on' AND (SELECT NULLIF(current_setting('app.user_email', true), '')) IS NULL);

DROP POLICY IF EXISTS aisc_runs_sched_insert ON ai_prism.schedule_runs;
CREATE POLICY aisc_runs_sched_insert ON ai_prism.schedule_runs FOR INSERT
  WITH CHECK (
    coalesce(current_setting('app.scheduler', true), '') = 'on' AND (SELECT NULLIF(current_setting('app.user_email', true), '')) IS NULL
    AND EXISTS (SELECT 1 FROM ai_prism.schedules s WHERE s.id = schedule_runs.schedule_id AND s.owner_email = schedule_runs.owner_email)
  );

DROP POLICY IF EXISTS aisc_runs_sched_update ON ai_prism.schedule_runs;
CREATE POLICY aisc_runs_sched_update ON ai_prism.schedule_runs FOR UPDATE
  USING (coalesce(current_setting('app.scheduler', true), '') = 'on' AND (SELECT NULLIF(current_setting('app.user_email', true), '')) IS NULL)
  WITH CHECK (coalesce(current_setting('app.scheduler', true), '') = 'on' AND (SELECT NULLIF(current_setting('app.user_email', true), '')) IS NULL);

-- the scheduler's own audit rows of a schedule run (start, finish, skip, awaiting), and nothing else
DROP POLICY IF EXISTS aisc_sched_audit ON ai_prism.admin_audit;
CREATE POLICY aisc_sched_audit ON ai_prism.admin_audit FOR INSERT
  WITH CHECK (
    coalesce(current_setting('app.scheduler', true), '') = 'on' AND NULLIF(current_setting('app.user_email', true), '') IS NULL
    AND actor_hash = 'system' AND action LIKE 'schedule.run.%'
  );
