-- 0020_sharing_hardening (ui-polish-r3 SH1, D84 = A): the project protections that ship before any chat or artifact sharing.
--
-- Why: a project member reads the whole chat of another member, and a Genie conversation was keyed by (session, space) only, so
-- member B's turn continued member A's Genie thread with B's token. Sharing anything built from governed data is a disclosure by
-- someone authorized to read it; the honest mitigations are consent, minimization, scope, traceability and a kill switch
-- (design 2026-11-30, section "Project back-ports").
--
-- What:
--   1. chat_genie_conversations.user_email: the Genie conversation is per (session, space, USER). The primary key
--      (session_id, space_id) becomes the unique index (session_id, space_id, coalesce(user_email, '')). A row written before this
--      migration has user_email NULL and belongs to the chat's creator (the app reads it that way).
--   2. chat_genie_conversations.seed_chars / seed_source: where the Genie context seed (a later PR) records what it sent; nullable,
--      written once.
--   2b. chat_compactions.payload_free: a stored summary is replayed into every reader's later turns and shown as a divider, and one made
--      while the chat was personal carries the owner's raw tool results (the recap folded into it). `payload_free` is false by default,
--      so every row written before this migration (all of them built with payloads) counts as payload-bearing. New rows are written
--      true when the chat was shared at summary time (server/compaction.ts, server/db.ts insertCompaction). In a chat that is in a
--      project only payload-free summaries are read (listCompactions): a payload-bearing one stays stored (a detach back to personal
--      shows it again) and the next compaction folds the whole chat into a payload-free summary.
--   3. The Artifacts-tab indexes: (user_email, updated_at DESC) on decks, spreadsheets and documents; (user_email, created_at DESC)
--      on images.
--   4. aipa_project_audit_insert: a signed-in user may append the project.* audit rows of his own mutation (member add / role / remove,
--      chat attach / detach) to admin_audit, in the transaction of that mutation: only those five actions, only for a project he is a
--      member of, details capped at 2 KB; admins still read, nobody updates or deletes (append-only).
--
-- DDL only (after 0003 a migration never touches rows), idempotent, no CREATE INDEX CONCURRENTLY.
-- Policy prefix aipa_: neither 0003 ('aip\_%') nor 0007 ('aipr\_%') nor 0008 ('aipj\_%') drops it.
-- chat_genie_conversations has NO primary key after this migration, only the expression unique index (valid for ON CONFLICT
-- inference); do not 'restore' one.
ALTER TABLE ai_prism.chat_genie_conversations ADD COLUMN IF NOT EXISTS user_email TEXT;
ALTER TABLE ai_prism.chat_genie_conversations ADD COLUMN IF NOT EXISTS seed_chars INTEGER;
ALTER TABLE ai_prism.chat_genie_conversations ADD COLUMN IF NOT EXISTS seed_source TEXT;

ALTER TABLE ai_prism.chat_compactions ADD COLUMN IF NOT EXISTS payload_free BOOLEAN NOT NULL DEFAULT false;

DO $mig$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'ai_prism.chat_genie_conversations'::regclass AND conname = 'chat_genie_conversations_seed_source_check') THEN
    ALTER TABLE ai_prism.chat_genie_conversations
      ADD CONSTRAINT chat_genie_conversations_seed_source_check
      CHECK (seed_source IS NULL OR seed_source IN ('compaction', 'aux', 'skipped', 'rejected'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'ai_prism.chat_genie_conversations'::regclass AND conname = 'chat_genie_conversations_user_email_check') THEN
    ALTER TABLE ai_prism.chat_genie_conversations
      ADD CONSTRAINT chat_genie_conversations_user_email_check
      CHECK (user_email IS NULL OR (user_email <> '' AND user_email = lower(user_email)));
  END IF;
  -- the key moves from (session_id, space_id) to (session_id, space_id, coalesce(user_email, ''))
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'ai_prism.chat_genie_conversations'::regclass AND conname = 'chat_genie_conversations_pkey') THEN
    ALTER TABLE ai_prism.chat_genie_conversations DROP CONSTRAINT chat_genie_conversations_pkey;
  END IF;
END
$mig$;

CREATE UNIQUE INDEX IF NOT EXISTS chat_genie_conversations_user_key
  ON ai_prism.chat_genie_conversations (session_id, space_id, (coalesce(user_email, '')));

CREATE INDEX IF NOT EXISTS idx_chat_decks_user_updated ON ai_prism.chat_decks (user_email, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_chat_spreadsheets_user_updated ON ai_prism.chat_spreadsheets (user_email, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_chat_documents_user_updated ON ai_prism.chat_documents (user_email, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_chat_images_user_created ON ai_prism.chat_images (user_email, created_at DESC);

-- The policy is in the admin_audit family (aipa_, like 0010's aipa_admin_read), NOT aips_: the share tables of a later migration own
-- 'aips\_%' and a bulk drop of that pattern (the 0005 / 0008 way) must never take this policy with it.
-- WITH CHECK, all of it:
--   * an identified caller and one of the five actions;
--   * a STRICT target 'project:<digits>' that the caller is a member of NOW (the membership set, ADR 0016, inside a CASE so the
--     bigint cast never runs on a malformed target); the leave of a member is audited BEFORE his row is deleted, in the same
--     transaction, so no exception is needed for it;
--   * details of at most 2048 bytes: the policy cannot read content, but it can stop the trail being stuffed.
-- Known residual: actor_hash is an HMAC with an app-held key and cannot be checked in the database; the app is the only writer.
DROP POLICY IF EXISTS aips_audit_insert ON ai_prism.admin_audit;
DROP POLICY IF EXISTS aipa_project_audit_insert ON ai_prism.admin_audit;
CREATE POLICY aipa_project_audit_insert ON ai_prism.admin_audit FOR INSERT
  WITH CHECK (
    NULLIF(current_setting('app.user_email', true), '') IS NOT NULL
    AND action IN ('project.member_add', 'project.member_role', 'project.member_remove', 'project.session_attach', 'project.session_detach')
    AND pg_column_size(details) <= 2048
    AND CASE WHEN target ~ '^project:[0-9]{1,18}$'
             THEN substring(target from 9)::bigint = ANY ((SELECT ai_prism.aip_my_project_ids())::bigint[])
             ELSE false END
  );
