-- 0058_cost_reconcile: what lets every cost figure add up.
--
-- usage_ledger.turn_id     the request (turn) that spent the row. chat_messages.turn_id carries the same id on the answer
--                          the turn wrote, so a footer can show its whole turn (answer + that turn's intent, title,
--                          embeddings, web search) instead of the answer alone. NULL = a row from before this column.
-- usage_ledger.context     'smoke' (the deploy check's own run) | 'scheduled' (an unattended run) | NULL. The month dialog
--                          shows these as their own lines; they are still in the month's total (real spend).
-- usage_ledger.session_ref the chat the row was spent in, copied at insert. session_id goes NULL when the chat is deleted
--                          (the spend stays); session_ref survives, which tells "a deleted chat" from "never had a chat".
-- Idempotent.
ALTER TABLE ai_prism.usage_ledger ADD COLUMN IF NOT EXISTS turn_id TEXT;
ALTER TABLE ai_prism.usage_ledger ADD COLUMN IF NOT EXISTS context TEXT;
ALTER TABLE ai_prism.usage_ledger ADD COLUMN IF NOT EXISTS session_ref BIGINT;
ALTER TABLE ai_prism.chat_messages ADD COLUMN IF NOT EXISTS turn_id TEXT;
CREATE INDEX IF NOT EXISTS idx_usage_ledger_session_turn ON ai_prism.usage_ledger (session_id, turn_id) WHERE turn_id IS NOT NULL;
