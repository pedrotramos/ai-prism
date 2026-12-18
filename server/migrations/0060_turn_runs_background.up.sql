-- 0060_turn_runs_background (v2-scope bg-turns): which finished turns the user has not seen.
--
-- A turn keeps running on the server when the user leaves its chat (the TurnRunner, 0039). The client tells the server the moment it leaves
-- (backgrounded_at) and when the chat is opened again (opened_at); a run that ended after being backgrounded and not opened since is the chat's unread
-- dot. A turn that ends while the user watches it is never backgrounded, so it never creates one. Both columns are plain timestamps on the run
-- (owner-only RLS of 0039 already covers them; the guard trigger only freezes identity columns). No content is stored here, only ids and times.
--
-- DDL only, idempotent. Down: 0060_turn_runs_background.down.sql.

ALTER TABLE ai_prism.turn_runs ADD COLUMN IF NOT EXISTS backgrounded_at TIMESTAMPTZ;
ALTER TABLE ai_prism.turn_runs ADD COLUMN IF NOT EXISTS opened_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS turn_runs_unread ON ai_prism.turn_runs (owner_email) WHERE backgrounded_at IS NOT NULL AND opened_at IS NULL;
