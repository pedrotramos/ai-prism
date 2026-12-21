-- 0065_agent_run_identity down: drops the identity mark (the runs themselves stay, and so does their audit trail in admin_audit). Idempotent.
ALTER TABLE ai_prism.agent_runs DROP CONSTRAINT IF EXISTS agent_runs_run_as_check;
ALTER TABLE ai_prism.agent_runs DROP COLUMN IF EXISTS run_as;
