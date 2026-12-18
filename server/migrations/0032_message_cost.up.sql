-- 0032_message_cost (w1-cost-audit): the cost of an answer, as the ledger priced it.
--
-- chat_messages.cost_usd  USD of the model calls that produced this answer (the ledger's `chat` rows of the turn: cache
--                         reads/writes and Gemini/image output priced like usage_ledger, frozen at call time). NULL = a
--                         message written before this column, a user message, or an unpriced model: the client then falls back
--                         to its list-price estimate. It is what the answer footer shows, so the footers of a chat add up to the
--                         ledger's `chat` total (and the month figure of the sidebar) instead of being re-priced from raw tokens.
-- Idempotent.
ALTER TABLE ai_prism.chat_messages ADD COLUMN IF NOT EXISTS cost_usd NUMERIC(14,6);
