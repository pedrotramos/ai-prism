-- 0059_cost_reconcile_refs down: drops the trigger, its function and the message-side index. The backfilled session_ref values stay
-- (0058 owns the column; its own down drops it). Idempotent.
DROP TRIGGER IF EXISTS aip_usage_ledger_session_ref ON ai_prism.usage_ledger;
DROP FUNCTION IF EXISTS ai_prism.aip_usage_ledger_session_ref();
DROP INDEX IF EXISTS ai_prism.idx_chat_messages_session_turn;
