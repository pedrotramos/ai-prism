-- 0036_artifact_versions (rollback): removes the version history, the head triggers and the bookkeeping columns.
-- DATA LOSS: every version written after the upgrade goes with artifact_versions and share_versions, and the `versions` shares (a v2 manifest listing
-- selected versions) then list nothing: REVOKE THEM FIRST. The head rows keep their current content, so a 1.x reader keeps working; take a Lakebase
-- branch before the upgrade if the history matters. Idempotent.
DO $down$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['chat_decks', 'chat_spreadsheets', 'chat_documents'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS aipv_head_before ON ai_prism.%I', t);
    EXECUTE format('DROP TRIGGER IF EXISTS aipv_head_after ON ai_prism.%I', t);
    EXECUTE format('DROP TRIGGER IF EXISTS aipv_head_delete ON ai_prism.%I', t);
  END LOOP;
END
$down$;

DROP TABLE IF EXISTS ai_prism.share_versions;
DROP TABLE IF EXISTS ai_prism.artifact_versions;

DROP FUNCTION IF EXISTS ai_prism.aip_my_shared_version_ids();
DROP FUNCTION IF EXISTS ai_prism.aip_share_access(text, text, jsonb, text);
DROP FUNCTION IF EXISTS ai_prism.aipv_head_before();
DROP FUNCTION IF EXISTS ai_prism.aipv_head_after();
DROP FUNCTION IF EXISTS ai_prism.aipv_head_delete();
DROP FUNCTION IF EXISTS ai_prism.aipv_version_guard();
DROP FUNCTION IF EXISTS ai_prism.aipv_body(text, jsonb);

ALTER TABLE ai_prism.chat_decks DROP COLUMN IF EXISTS version_no, DROP COLUMN IF EXISTS head_dirty, DROP COLUMN IF EXISTS version_phase, DROP COLUMN IF EXISTS superseded_by;
ALTER TABLE ai_prism.chat_spreadsheets DROP COLUMN IF EXISTS version_no, DROP COLUMN IF EXISTS head_dirty, DROP COLUMN IF EXISTS version_phase, DROP COLUMN IF EXISTS superseded_by;
ALTER TABLE ai_prism.chat_documents DROP COLUMN IF EXISTS version_no, DROP COLUMN IF EXISTS head_dirty, DROP COLUMN IF EXISTS version_phase, DROP COLUMN IF EXISTS superseded_by;
