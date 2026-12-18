-- 0060_turn_runs_background down: drops the unread marks (the runs themselves stay). Idempotent.
DROP INDEX IF EXISTS ai_prism.turn_runs_unread;
ALTER TABLE ai_prism.turn_runs DROP COLUMN IF EXISTS opened_at;
ALTER TABLE ai_prism.turn_runs DROP COLUMN IF EXISTS backgrounded_at;
