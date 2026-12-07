-- 0041_schedules (rollback): drops the schedule tables with their policies, indexes and guards. DESTRUCTIVE for schedule history and the stored
-- schedules (names and prompts included): the documented rollback of the feature is the envelope switch off plus a redeploy, with the schema kept.
-- The audit policy is dropped first (it is on admin_audit, a table this migration does not own). Idempotent.
DROP POLICY IF EXISTS aisc_sched_audit ON ai_prism.admin_audit;
DROP TABLE IF EXISTS ai_prism.schedule_runs;
DROP TABLE IF EXISTS ai_prism.schedule_contents;
DROP TABLE IF EXISTS ai_prism.schedules;
DROP FUNCTION IF EXISTS ai_prism.aisc_runs_guard();
DROP FUNCTION IF EXISTS ai_prism.aisc_schedules_guard();
