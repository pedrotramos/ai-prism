-- 0024_ds_owner_edits_global (ui-polish-r3 P4, decision D90): the OWNER of a global design system keeps editing it.
--
-- Why: a design system can be global (shared with everyone) and keep its owner (the row's user_email, e.g. an admin who has since
-- lost the flag). 0003 let a global row be written only with the admin flag, so that owner got 403 on their own design system.
-- The edit rule is: the owner, or an app admin on a global row. The app queries already say so; this aligns the row policies.
--
-- What: deck_templates only (skills keep 0003's policies). UPDATE and DELETE: the caller owns the row OR (global AND admin
-- flag). WITH CHECK keeps the row the caller's (the owner cannot hand it away) or an admin's global write. INSERT is
-- unchanged (a personal row, or an admin's global one). Because "owner" now passes the update policy whatever the scope, a
-- BEFORE UPDATE trigger keeps the scope an admin matter: a session acting for a user (app.user_email set) may change a row's scope
-- only with the admin flag; sessions with no identity (the migration runner, maintenance) are not affected.
-- DDL only; idempotent (policies and the trigger are dropped and recreated).
DO $mig$
DECLARE
  me constant text := 'NULLIF(current_setting(''app.user_email'', true), '''')';
  is_admin constant text := '(coalesce(current_setting(''app.is_admin'', true), '''') = ''on'')';
  rule constant text := format('(user_email = %s OR (scope = ''global'' AND %s))', me, is_admin);
BEGIN
  IF to_regclass('ai_prism.deck_templates') IS NULL THEN
    RETURN;
  END IF;
  DROP POLICY IF EXISTS aip_update ON ai_prism.deck_templates;
  DROP POLICY IF EXISTS aip_delete ON ai_prism.deck_templates;
  EXECUTE format('CREATE POLICY aip_update ON ai_prism.deck_templates FOR UPDATE USING %s WITH CHECK %s', rule, rule);
  EXECUTE format('CREATE POLICY aip_delete ON ai_prism.deck_templates FOR DELETE USING %s', rule);
END
$mig$;

CREATE OR REPLACE FUNCTION ai_prism.aip_deck_templates_scope_guard() RETURNS trigger
LANGUAGE plpgsql AS $fn$
BEGIN
  IF NEW.scope IS DISTINCT FROM OLD.scope
     AND NULLIF(current_setting('app.user_email', true), '') IS NOT NULL
     AND coalesce(current_setting('app.is_admin', true), '') <> 'on' THEN
    RAISE EXCEPTION 'only an admin may change the scope of a design system' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$fn$;

DROP TRIGGER IF EXISTS aip_deck_templates_scope_guard ON ai_prism.deck_templates;
CREATE TRIGGER aip_deck_templates_scope_guard BEFORE UPDATE ON ai_prism.deck_templates
  FOR EACH ROW EXECUTE FUNCTION ai_prism.aip_deck_templates_scope_guard();
