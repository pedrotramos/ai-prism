-- 0021_artifact_concurrency (rollback): drops the revision and lease columns of spreadsheets and
-- documents and `updated_by` on decks, spreadsheets and documents. The deck revision and lease of
-- 0014 stay.
-- DATA LOSS: revision counters and the "edited by" record go with the columns; saves of
-- spreadsheets and documents go back to last-write-wins, and a lease held by a running AI edit is
-- lost (the edit then writes unconditionally). Roll back M-shares (live edit) first. Idempotent.
ALTER TABLE IF EXISTS ai_prism.chat_documents DROP COLUMN IF EXISTS updated_by;
ALTER TABLE IF EXISTS ai_prism.chat_spreadsheets DROP COLUMN IF EXISTS updated_by;
ALTER TABLE IF EXISTS ai_prism.chat_decks DROP COLUMN IF EXISTS updated_by;
ALTER TABLE IF EXISTS ai_prism.chat_documents DROP COLUMN IF EXISTS tweak_claim_until;
ALTER TABLE IF EXISTS ai_prism.chat_documents DROP COLUMN IF EXISTS tweak_claim;
ALTER TABLE IF EXISTS ai_prism.chat_documents DROP COLUMN IF EXISTS revision;
ALTER TABLE IF EXISTS ai_prism.chat_spreadsheets DROP COLUMN IF EXISTS tweak_claim_until;
ALTER TABLE IF EXISTS ai_prism.chat_spreadsheets DROP COLUMN IF EXISTS tweak_claim;
ALTER TABLE IF EXISTS ai_prism.chat_spreadsheets DROP COLUMN IF EXISTS revision;
