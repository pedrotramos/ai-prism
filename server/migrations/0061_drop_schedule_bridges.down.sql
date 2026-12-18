-- 0061_drop_schedule_bridges (rollback): recreates ai_prism.schedule_bridges EMPTY, exactly as 0054 made it (same columns and CHECKs, ENABLE + FORCE row-level
-- security, the same two policies: owner ALL, scheduler read). The rows dropped by the up file are not restored. Needs the table owner. Idempotent (the policies are
-- dropped and recreated). The app role's DML on the table comes from the grants step that follows every migration run (server/db/grants.ts), as for any table.
CREATE TABLE IF NOT EXISTS ai_prism.schedule_bridges (
  owner_email TEXT PRIMARY KEY,
  job_id BIGINT NOT NULL,
  script_version INTEGER NOT NULL DEFAULT 1,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'active', 'broken')),
  code TEXT CHECK (code ~ '^[a-z_]{1,48}$'),
  verified_at TIMESTAMPTZ,
  registered_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE ai_prism.schedule_bridges ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_prism.schedule_bridges FORCE ROW LEVEL SECURITY;

DO $down$
DECLARE
  me constant text := '(SELECT NULLIF(current_setting(''app.user_email'', true), ''''))';
  sched constant text := '(coalesce(current_setting(''app.scheduler'', true), '''') = ''on'' AND (SELECT NULLIF(current_setting(''app.user_email'', true), '''')) IS NULL)';
BEGIN
  EXECUTE 'DROP POLICY IF EXISTS aisc_bridges_owner ON ai_prism.schedule_bridges';
  EXECUTE format('CREATE POLICY aisc_bridges_owner ON ai_prism.schedule_bridges FOR ALL USING (owner_email = %s) WITH CHECK (owner_email = %s)', me, me);
  EXECUTE 'DROP POLICY IF EXISTS aisc_bridges_sched_read ON ai_prism.schedule_bridges';
  EXECUTE format('CREATE POLICY aisc_bridges_sched_read ON ai_prism.schedule_bridges FOR SELECT USING (%s)', sched);
END
$down$;
