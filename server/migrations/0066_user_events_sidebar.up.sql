-- 0066_user_events_sidebar (fb-sidebar, feedback 7): the user_events.kind CHECK also admits 'sidebar_changed' (pins, chats and projects changed in
-- another tab or device: the sidebar reloads that list). Payload: { scope } only, never titles. Idempotent: the constraint is dropped and recreated.
ALTER TABLE ai_prism.user_events DROP CONSTRAINT IF EXISTS user_events_kind_check;
ALTER TABLE ai_prism.user_events ADD CONSTRAINT user_events_kind_check CHECK (kind IN ('schedule_run_finished', 'agent_run_finished', 'turn_finished', 'sidebar_changed'));
