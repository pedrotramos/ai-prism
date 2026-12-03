-- 0035_tool_call_result_refs (item 34, full Genie result export): what the server needs to re-run a Genie answer's query for the CSV.
--
-- Why: a Genie One answer reaches the app as 50 sample rows (5,000 at most in Genie's own inline chunk). The complete file is made by
-- re-running the answer's SQL on the user's own token (Statement Execution, EXTERNAL_LINKS + CSV). The SQL must therefore be stored
-- SERVER-SIDE with the tool call that produced it, and is never taken from the client.
--
-- What: chat_tool_calls.result_refs JSONB NULL, `{ deepLink, items: [{ kind, conversationId, responseId, itemId, sql, columns,
-- inlineRows, truncated }] }` (at most 4 items, SQL at most 20,000 characters each, at most 1,000 columns each). NULL for every call that has no result
-- to export (all existing rows). Two limits that agree: the app trims a ref to 512 KiB (JSON bytes) at WRITE time, dropping its last items and logging
-- the reason, so a ref can never fail the commit of its answer (server/resultRefsBudget.ts); the CHECK refuses what slips past at 1 MiB of its
-- jsonb TEXT form (Postgres adds a space after every `:` and `,`, so the text form is a little longer than the JSON the app measured).
--
-- No policy or grant changes: the column rides the table's existing policies (owner of the chat, or a member of its project) and the
-- table grants, so the policy total stays at 173. The messages payload never selects the SQL (only a summary without it); a share
-- snapshot and a compaction never copy this column (payload withholding, D84).
-- DDL only (after 0003 a migration never touches rows); idempotent.
ALTER TABLE ai_prism.chat_tool_calls ADD COLUMN IF NOT EXISTS result_refs JSONB;
-- The constraint is dropped and added again so a database that ran an earlier body of this file converges on the same limit.
DO $mig$
BEGIN
  ALTER TABLE ai_prism.chat_tool_calls DROP CONSTRAINT IF EXISTS chat_tool_calls_result_refs_size;
  ALTER TABLE ai_prism.chat_tool_calls
    ADD CONSTRAINT chat_tool_calls_result_refs_size CHECK (result_refs IS NULL OR octet_length(result_refs::text) <= 1048576);
END
$mig$;
