-- 0043_studio_agents (rollback): drops the Studio agent tables and their functions. DATA LOSS: every Studio agent, version, member and run.
-- The documented rollback of the feature is the settings switch, not this file. Idempotent.
DROP TABLE IF EXISTS ai_prism.studio_agent_runs;
DROP TABLE IF EXISTS ai_prism.studio_agent_members;
ALTER TABLE IF EXISTS ai_prism.studio_agents DROP CONSTRAINT IF EXISTS studio_agents_published_fk;
DROP TABLE IF EXISTS ai_prism.studio_agent_versions;
DROP TABLE IF EXISTS ai_prism.studio_agents;
DROP FUNCTION IF EXISTS ai_prism.aip_my_agent_version_ids();
DROP FUNCTION IF EXISTS ai_prism.aip_my_agent_ids(int);
DROP FUNCTION IF EXISTS ai_prism.aip_studio_agents_guard();
DROP FUNCTION IF EXISTS ai_prism.aip_agent_versions_immutable();
DROP FUNCTION IF EXISTS ai_prism.aip_run_steps_ok(jsonb);
