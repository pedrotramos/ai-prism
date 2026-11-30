-- 0026_artifact_audit down: drops the policy. Touches no data (the artifact.delete rows already written stay: admin_audit is append-only).
DROP POLICY IF EXISTS aipa_artifact_audit_insert ON ai_prism.admin_audit;
