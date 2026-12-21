-- 0065_agent_run_identity (C-09, design-2-1.md 6.1, ADR-0031): agent_runs.run_as records the identity a run's data plane used.
-- A scheduled agent now runs as its OWNER through the offline grant (ADR-0026); every run that exists before this migration ran as the app's service principal,
-- so those rows are backfilled 'app_sp' (the column is added with that default, which fills them), and the default then becomes 'user' for every new row.
-- Idempotent: the column and the CHECK are added once, the default is set each time. The down file drops the column.
ALTER TABLE ai_prism.agent_runs ADD COLUMN IF NOT EXISTS run_as text NOT NULL DEFAULT 'app_sp';
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'ai_prism.agent_runs'::regclass AND conname = 'agent_runs_run_as_check') THEN
    ALTER TABLE ai_prism.agent_runs ADD CONSTRAINT agent_runs_run_as_check CHECK (run_as IN ('user', 'app_sp'));
  END IF;
END $$;
ALTER TABLE ai_prism.agent_runs ALTER COLUMN run_as SET DEFAULT 'user';
