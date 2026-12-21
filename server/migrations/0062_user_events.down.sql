-- 0062_user_events (rollback): drops the heads function and both tables with their policies. DATA LOSS is only the pending push events (a tab that was
-- waiting for one falls back to its focus reloads); nothing references the tables. Needs the table owner. Idempotent.
DROP FUNCTION IF EXISTS ai_prism.aip_user_event_heads(text[]);
DROP TABLE IF EXISTS ai_prism.user_events;
DROP TABLE IF EXISTS ai_prism.user_event_heads;
