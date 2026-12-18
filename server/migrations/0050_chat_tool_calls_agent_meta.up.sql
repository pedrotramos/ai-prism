-- 0050_chat_tool_calls_agent_meta (v2-scope agents-t11, design-agents §6.2): the descriptor of an A2A agent call that ended auth_required, stored with the
-- tool call. The turn ends by reloading the thread from the server; without this the "Autorizar" card of the live stream would vanish the moment the answer
-- finished, and would never be there when the chat is opened later. It is the five fields the card reads (source, key, state, provider, reason), written by
-- the server only (server/agents/agentMeta.ts), never text from the agent: the CHECK keeps it a small object, so nothing free-form can ride in it.
-- The column inherits the table's RLS (a tool call is read through its message's session) and its grants. DDL only; idempotent (IF NOT EXISTS skips the
-- whole clause, CHECK included, when the column is there). Down: 0050_chat_tool_calls_agent_meta.down.sql.
ALTER TABLE ai_prism.chat_tool_calls
  ADD COLUMN IF NOT EXISTS agent_meta JSONB
  CHECK (agent_meta IS NULL OR (jsonb_typeof(agent_meta) = 'object' AND octet_length(agent_meta::text) <= 1024));
