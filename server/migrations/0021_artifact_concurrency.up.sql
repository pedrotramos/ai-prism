-- 0021_artifact_concurrency (SH4 / ui-polish-r3 P4): optimistic revision and the AI-edit lease on
-- spreadsheets and documents, and `updated_by` on the three editable artifact tables.
--
-- Why: decks already refuse a stale save (revision, 409 deck_conflict) and a second simultaneous AI
-- edit (lease, 409 deck_busy), see 0014. Spreadsheets and documents had neither: two tabs, or an
-- owner and a live editor (2.0.0 sharing), overwrote each other silently, and two AI edits both
-- spent model budget. Live edit on a shared artifact needs this first.
--
-- What:
--  * chat_spreadsheets and chat_documents: revision INT NOT NULL DEFAULT 1 (existing rows read as
--    revision 1; the default fills them), tweak_claim UUID and tweak_claim_until TIMESTAMPTZ, both
--    nullable: the same lease as 0014 (the app sets 120 s).
--  * chat_decks, chat_spreadsheets and chat_documents: updated_by TEXT NULL, the email of whoever
--    wrote the row last. NULL until the next write (no row is rewritten here).
--
-- No policy or grant changes: the columns ride the existing owner UPDATE policies and table grants.
-- DDL only (after 0003 a migration never touches rows); idempotent; no CREATE INDEX.
ALTER TABLE ai_prism.chat_spreadsheets ADD COLUMN IF NOT EXISTS revision INT NOT NULL DEFAULT 1;
ALTER TABLE ai_prism.chat_spreadsheets ADD COLUMN IF NOT EXISTS tweak_claim UUID;
ALTER TABLE ai_prism.chat_spreadsheets ADD COLUMN IF NOT EXISTS tweak_claim_until TIMESTAMPTZ;
ALTER TABLE ai_prism.chat_documents ADD COLUMN IF NOT EXISTS revision INT NOT NULL DEFAULT 1;
ALTER TABLE ai_prism.chat_documents ADD COLUMN IF NOT EXISTS tweak_claim UUID;
ALTER TABLE ai_prism.chat_documents ADD COLUMN IF NOT EXISTS tweak_claim_until TIMESTAMPTZ;
ALTER TABLE ai_prism.chat_decks ADD COLUMN IF NOT EXISTS updated_by TEXT;
ALTER TABLE ai_prism.chat_spreadsheets ADD COLUMN IF NOT EXISTS updated_by TEXT;
ALTER TABLE ai_prism.chat_documents ADD COLUMN IF NOT EXISTS updated_by TEXT;
