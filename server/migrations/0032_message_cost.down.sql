-- 0032_message_cost down. DATA LOSS: the stored cost of every answer goes; the usage_ledger rows stay. Idempotent.
ALTER TABLE ai_prism.chat_messages DROP COLUMN IF EXISTS cost_usd;
