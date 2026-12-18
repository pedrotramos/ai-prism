-- 0059_cost_reconcile_refs (QA r1 of #396, on top of 0058, which is left exactly as it was applied):
--
-- usage_ledger.session_ref  0058 added it but never filled it for rows that already existed, and an older app version (a rolling
--                           deploy) still inserts without it. Here: a BEFORE INSERT trigger copies session_id into it for every
--                           writer, and the existing rows of chats that still exist are backfilled. Deleting such a chat later
--                           then files its spend under "deleted chats" instead of "other / no chat". Rows of chats deleted BEFORE
--                           this point are unrecoverable (session_id is gone) and stay under "other".
-- idx_chat_messages_session_turn  the footer lookup is by (session_id, turn_id) on the message side too (0058 only indexed the ledger).
-- Idempotent.
CREATE INDEX IF NOT EXISTS idx_chat_messages_session_turn ON ai_prism.chat_messages (session_id, turn_id) WHERE turn_id IS NOT NULL;

CREATE OR REPLACE FUNCTION ai_prism.aip_usage_ledger_session_ref() RETURNS trigger
LANGUAGE plpgsql AS $fn$
BEGIN
  NEW.session_ref := COALESCE(NEW.session_ref, NEW.session_id);
  RETURN NEW;
END
$fn$;
DROP TRIGGER IF EXISTS aip_usage_ledger_session_ref ON ai_prism.usage_ledger;
CREATE TRIGGER aip_usage_ledger_session_ref BEFORE INSERT ON ai_prism.usage_ledger
  FOR EACH ROW EXECUTE FUNCTION ai_prism.aip_usage_ledger_session_ref();

-- Backfill: a row of a chat that still exists remembers its chat, so deleting the chat later files its spend under "deleted
-- chats" instead of "other". Rows of chats already deleted before this point are unrecoverable (session_id is gone).
-- The table has FORCE ROW LEVEL SECURITY and the runner sets no app identity, so a plain UPDATE would match 0 rows: FORCE goes off
-- for this transaction only (the owner role; the app role is bound by ENABLE either way), like server/db/backfillUsage.ts.
-- The runner wraps this file in one transaction, so FORCE is back on at COMMIT or the whole file rolls back.
ALTER TABLE ai_prism.usage_ledger NO FORCE ROW LEVEL SECURITY;
UPDATE ai_prism.usage_ledger SET session_ref = session_id WHERE session_ref IS NULL AND session_id IS NOT NULL;
ALTER TABLE ai_prism.usage_ledger FORCE ROW LEVEL SECURITY;
