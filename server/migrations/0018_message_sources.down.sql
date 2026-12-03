-- 0018_message_sources (rollback): drops chat_messages.sources and its size CHECK.
-- DATA LOSS: every stored source list goes with the column; the messages keep their content, and a `{{cite:n}}` marker left in
-- the content is rendered as nothing by every client (and stripped from copy and from the history replayed to the model).
-- Idempotent.
ALTER TABLE IF EXISTS ai_prism.chat_messages DROP CONSTRAINT IF EXISTS chat_messages_sources_size;
ALTER TABLE IF EXISTS ai_prism.chat_messages DROP COLUMN IF EXISTS sources;
