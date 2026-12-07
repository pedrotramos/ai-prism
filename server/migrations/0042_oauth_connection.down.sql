-- 0042_oauth_connection (rollback): drops the health function, its policy and the one-row table. DATA LOSS: only the last good / failed
-- time of the token endpoint (the admin's choice in app_settings['oauth_connection'] is untouched; the status falls back to "unverified").
-- Idempotent.
DROP FUNCTION IF EXISTS ai_prism.oauth_connection_report(boolean, text);
DROP POLICY IF EXISTS aipoc_health_read ON ai_prism.oauth_connection_health;
DROP TABLE IF EXISTS ai_prism.oauth_connection_health;
