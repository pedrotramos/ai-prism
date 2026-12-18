-- 0020_sharing_hardening (rollback): drops the per-user Genie key, the seed columns, the Artifacts-tab indexes and the audit policy.
-- DATA LOSS: the seed columns and every user_email of a Genie conversation go with the columns. When a chat holds Genie
-- conversations of SEVERAL users for one space (what the per-user key allows), the old key (session_id, space_id) cannot hold them:
-- this file REFUSES to run until those rows are resolved by an owner command (keep one per (session, space)); nothing is deleted
-- here, because after 0003 a migration never touches rows. The owner command is `node scripts/migrate.mjs dedupe-genie-conversations`
-- (server/db/dedupeGenie.ts): it keeps one row per (session, space), the chat creator's first; docs/operations.md has the order. The project.* rows already written to admin_audit stay (append-only).
-- Idempotent.
ALTER TABLE IF EXISTS ai_prism.chat_compactions DROP COLUMN IF EXISTS payload_free;
DROP POLICY IF EXISTS aipa_project_audit_insert ON ai_prism.admin_audit;
DROP POLICY IF EXISTS aips_audit_insert ON ai_prism.admin_audit;
DROP INDEX IF EXISTS ai_prism.idx_chat_images_user_created;
DROP INDEX IF EXISTS ai_prism.idx_chat_documents_user_updated;
DROP INDEX IF EXISTS ai_prism.idx_chat_spreadsheets_user_updated;
DROP INDEX IF EXISTS ai_prism.idx_chat_decks_user_updated;

DO $mig$
BEGIN
  IF to_regclass('ai_prism.chat_genie_conversations') IS NULL THEN
    RETURN;
  END IF;
  IF EXISTS (SELECT 1 FROM ai_prism.chat_genie_conversations GROUP BY session_id, space_id HAVING count(*) > 1) THEN
    RAISE EXCEPTION '0020 down: some chats hold Genie conversations of several users for one space; run the owner command `node scripts/migrate.mjs dedupe-genie-conversations` (it keeps one row per session and space), then run the rollback again';
  END IF;
  DROP INDEX IF EXISTS ai_prism.chat_genie_conversations_user_key;
  ALTER TABLE ai_prism.chat_genie_conversations DROP CONSTRAINT IF EXISTS chat_genie_conversations_user_email_check;
  ALTER TABLE ai_prism.chat_genie_conversations DROP CONSTRAINT IF EXISTS chat_genie_conversations_seed_source_check;
  ALTER TABLE ai_prism.chat_genie_conversations DROP COLUMN IF EXISTS seed_source;
  ALTER TABLE ai_prism.chat_genie_conversations DROP COLUMN IF EXISTS seed_chars;
  ALTER TABLE ai_prism.chat_genie_conversations DROP COLUMN IF EXISTS user_email;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'ai_prism.chat_genie_conversations'::regclass AND conname = 'chat_genie_conversations_pkey') THEN
    ALTER TABLE ai_prism.chat_genie_conversations ADD CONSTRAINT chat_genie_conversations_pkey PRIMARY KEY (session_id, space_id);
  END IF;
END
$mig$;
