-- 0037_model_routing down. DATA LOSS: the routing disclosure of every answer goes; the messages and the usage_ledger rows stay. Idempotent.
ALTER TABLE ai_prism.chat_messages DROP COLUMN IF EXISTS model_route;
