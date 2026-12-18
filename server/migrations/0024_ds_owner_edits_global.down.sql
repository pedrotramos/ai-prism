-- 0024_ds_owner_edits_global (rollback): back to 0003's policies on deck_templates (a global row is written only with the
-- admin flag) and drops the scope guard. Idempotent.
DO $down$
DECLARE
  me constant text := 'NULLIF(current_setting(''app.user_email'', true), '''')';
  is_admin constant text := '(coalesce(current_setting(''app.is_admin'', true), '''') = ''on'')';
  own constant text := format('((user_email = %s AND scope <> ''global'') OR (scope = ''global'' AND %s))', me, is_admin);
BEGIN
  IF to_regclass('ai_prism.deck_templates') IS NULL THEN
    RETURN;
  END IF;
  DROP TRIGGER IF EXISTS aip_deck_templates_scope_guard ON ai_prism.deck_templates;
  DROP POLICY IF EXISTS aip_update ON ai_prism.deck_templates;
  DROP POLICY IF EXISTS aip_delete ON ai_prism.deck_templates;
  EXECUTE format('CREATE POLICY aip_update ON ai_prism.deck_templates FOR UPDATE USING %s WITH CHECK %s', own, own);
  EXECUTE format('CREATE POLICY aip_delete ON ai_prism.deck_templates FOR DELETE USING %s', own);
END
$down$;
DROP FUNCTION IF EXISTS ai_prism.aip_deck_templates_scope_guard();
