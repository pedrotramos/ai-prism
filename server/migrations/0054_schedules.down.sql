-- 0054_schedules (rollback): drops the five schedule tables with their policies, indexes and the guard trigger and function. DATA LOSS: every saved
-- schedule, its content, its run history and every registered bridge go with the tables. Nothing else references them: turn runs and chats a schedule
-- started keep their rows as ordinary chats (route 'schedule'). Needs the table owner. Idempotent.
DROP TABLE IF EXISTS ai_prism.schedule_runs;
DROP TABLE IF EXISTS ai_prism.schedule_dispatches;
DROP TABLE IF EXISTS ai_prism.schedule_contents;
DROP TABLE IF EXISTS ai_prism.schedule_bridges;
DROP TABLE IF EXISTS ai_prism.schedules;
DROP FUNCTION IF EXISTS ai_prism.aisc_schedules_guard();
