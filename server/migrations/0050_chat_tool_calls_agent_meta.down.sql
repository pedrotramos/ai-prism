-- 0050_chat_tool_calls_agent_meta (rollback): drops the column; the descriptors stored in it are lost (the cards of old chats simply do not show). Idempotent.
ALTER TABLE ai_prism.chat_tool_calls DROP COLUMN IF EXISTS agent_meta;
