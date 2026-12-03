-- 0018_message_sources (ui-polish-r2 C2, citations): the sources a message's answer consulted, stored with the message.
--
-- Why: the answer cites its sources with {{cite:n}} markers in the content; the list they point at (title, kind, page, url,
-- explorer link...) must reload with the message. It is derived only from structured tool and attachment data at the turn
-- (never from model text) and written in the same transaction as the answer (server/db/turnCommit.ts).
--
-- What: chat_messages.sources JSONB NULL, `[{id, n, kind, title, via?, fullName?, page?, url?, host?, publishedAt?, rows?,
-- explorerUrl?, toolCallId}]`. NULL for every message without sources (all existing rows). A CHECK bounds the stored size at
-- 65536 bytes: the app caps the registry (24 sources, bounded fields), the database refuses what slips past.
--
-- No policy or grant changes: the column rides the table's existing policies (owner of the chat, or a member of its project)
-- and the table grants. Each regenerate variant is its own row, so it keeps its own sources.
-- DDL only (after 0003 a migration never touches rows); idempotent.
ALTER TABLE ai_prism.chat_messages ADD COLUMN IF NOT EXISTS sources JSONB;
DO $mig$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'ai_prism.chat_messages'::regclass AND conname = 'chat_messages_sources_size') THEN
    ALTER TABLE ai_prism.chat_messages
      ADD CONSTRAINT chat_messages_sources_size CHECK (sources IS NULL OR pg_column_size(sources) <= 65536);
  END IF;
END
$mig$;
