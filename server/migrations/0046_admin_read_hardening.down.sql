-- 0046_admin_read_hardening (rollback): drops the four aip_admin_* functions and the two aipo_definer_read policies, and puts back
-- 0007's aip_admin_read (admin_audit) and 0010's aipa_admin_read (usage_ledger). Roll the code back first: the previous release reads the
-- raw tables. No row is touched. Idempotent.
DROP FUNCTION IF EXISTS ai_prism.aip_admin_list_audit(int, bigint, text, text);
DROP FUNCTION IF EXISTS ai_prism.aip_admin_audit_count(text);
DROP FUNCTION IF EXISTS ai_prism.aip_admin_bootstrap_seen(text[], text);
DROP FUNCTION IF EXISTS ai_prism.aip_admin_ledger_rollup(timestamptz, timestamptz, text, text);

DROP POLICY IF EXISTS aipo_definer_read ON ai_prism.admin_audit;
DROP POLICY IF EXISTS aip_admin_read ON ai_prism.admin_audit;
CREATE POLICY aip_admin_read ON ai_prism.admin_audit FOR SELECT
  USING ((coalesce(current_setting('app.is_admin', true), '') = 'on'));

DROP POLICY IF EXISTS aipo_definer_read ON ai_prism.usage_ledger;
DROP POLICY IF EXISTS aipa_admin_read ON ai_prism.usage_ledger;
CREATE POLICY aipa_admin_read ON ai_prism.usage_ledger FOR SELECT
  USING (
    coalesce(current_setting('app.is_admin', true), '') = 'on'
    AND NULLIF(current_setting('app.user_email', true), '') IS NOT NULL
  );

DROP INDEX IF EXISTS ai_prism.idx_usage_ledger_created_at;
