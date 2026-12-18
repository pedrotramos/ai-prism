-- 0058_cost_reconcile down. DATA LOSS: the turn ids, the smoke/scheduled marks and the deleted-chat references of the ledger go;
-- the rows and their costs stay (the month total is unchanged, the dialog falls back to fewer lines). Idempotent.
DROP INDEX IF EXISTS ai_prism.idx_usage_ledger_session_turn;
ALTER TABLE ai_prism.chat_messages DROP COLUMN IF EXISTS turn_id;
ALTER TABLE ai_prism.usage_ledger DROP COLUMN IF EXISTS session_ref;
ALTER TABLE ai_prism.usage_ledger DROP COLUMN IF EXISTS context;
ALTER TABLE ai_prism.usage_ledger DROP COLUMN IF EXISTS turn_id;
