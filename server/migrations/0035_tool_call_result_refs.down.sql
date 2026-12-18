-- 0035_tool_call_result_refs (rollback): drops chat_tool_calls.result_refs and its size CHECK.
-- DATA LOSS: every stored result reference goes with the column; the chat keeps the tool call and its plain result, and the full-result
-- export of an answer already given is no longer offered. Idempotent.
ALTER TABLE IF EXISTS ai_prism.chat_tool_calls DROP CONSTRAINT IF EXISTS chat_tool_calls_result_refs_size;
ALTER TABLE IF EXISTS ai_prism.chat_tool_calls DROP COLUMN IF EXISTS result_refs;
