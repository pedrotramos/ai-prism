-- 0045_agent_catalog (rollback): drops the agent catalog, each user's agent state, the A2A context ids and the stored OAuth tokens (their policies
-- go with the tables). DATA LOSS: every catalog entry, state, context id and encrypted token (users reconnect). The documented rollback of the
-- feature is the settings switch, not this file. Idempotent.
DROP TABLE IF EXISTS ai_prism.user_oauth_tokens;
DROP TABLE IF EXISTS ai_prism.agent_contexts;
DROP TABLE IF EXISTS ai_prism.user_agent_state;
DROP TABLE IF EXISTS ai_prism.agent_catalog;
DROP FUNCTION IF EXISTS ai_prism.aip_agent_catalog_guard();
