-- 0066_user_events_sidebar (rollback): drops the sidebar events and restores the three-kind CHECK. Idempotent.
DELETE FROM ai_prism.user_events WHERE kind = 'sidebar_changed';
ALTER TABLE ai_prism.user_events DROP CONSTRAINT IF EXISTS user_events_kind_check;
ALTER TABLE ai_prism.user_events ADD CONSTRAINT user_events_kind_check CHECK (kind IN ('schedule_run_finished', 'agent_run_finished', 'turn_finished'));
