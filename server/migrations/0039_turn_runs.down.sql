-- 0039_turn_runs (rollback): drops turn_events and turn_runs with their policies and indexes. Non-destructive for chats and answers: the events are
-- transient and a committed answer lives in chat_messages. A run still in flight at the rollback loses its replay (the answer is still committed by
-- the process that runs it, if it survives). Idempotent.
DROP TABLE IF EXISTS ai_prism.turn_events;
DROP TABLE IF EXISTS ai_prism.turn_runs;
DROP FUNCTION IF EXISTS ai_prism.aitr_runs_guard();
