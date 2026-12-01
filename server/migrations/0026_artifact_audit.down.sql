-- 0026_artifact_audit down: drops the audit trigger, its function and policy, and the chat creator's delete policy. Touches no data
-- (the artifact.delete rows already written stay: admin_audit is append-only). After it, only the author can delete an artifact again (aip_owner).
DROP POLICY IF EXISTS aipa_artifact_audit_insert ON ai_prism.admin_audit;
DROP TRIGGER IF EXISTS aipa_artifact_deleted ON ai_prism.chat_decks;
DROP TRIGGER IF EXISTS aipa_artifact_deleted ON ai_prism.chat_spreadsheets;
DROP TRIGGER IF EXISTS aipa_artifact_deleted ON ai_prism.chat_documents;
DROP TRIGGER IF EXISTS aipa_artifact_deleted ON ai_prism.chat_images;
DROP FUNCTION IF EXISTS ai_prism.aipa_artifact_deleted();
DROP POLICY IF EXISTS aips_owner_delete_gate ON ai_prism.chat_decks;
DROP POLICY IF EXISTS aips_owner_delete_gate ON ai_prism.chat_spreadsheets;
DROP POLICY IF EXISTS aips_owner_delete_gate ON ai_prism.chat_documents;
DROP POLICY IF EXISTS aips_owner_delete_gate ON ai_prism.chat_images;
DROP POLICY IF EXISTS aips_session_owner_delete ON ai_prism.chat_decks;
DROP POLICY IF EXISTS aips_session_owner_delete ON ai_prism.chat_spreadsheets;
DROP POLICY IF EXISTS aips_session_owner_delete ON ai_prism.chat_documents;
DROP POLICY IF EXISTS aips_session_owner_delete ON ai_prism.chat_images;
