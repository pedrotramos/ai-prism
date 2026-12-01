-- 0027_shares down: drops sharing. Every live grant vanishes and every snapshot is LOST (the rows are deleted with the tables); the
-- release note says so. Restores aipj_session_guard to its 0005 body and leaves every policy of 0003 / 0005 / 0008 / 0012 untouched.
-- Idempotent (IF EXISTS everywhere). Order: policies and triggers first, then the functions they use, then the tables.
DROP POLICY IF EXISTS aipa_share_audit_insert ON ai_prism.admin_audit;

DO $down$
DECLARE
  p record;
  t text;
BEGIN
  FOR p IN SELECT polname, polrelid::regclass::text AS t FROM pg_policy
            WHERE polname = ANY (ARRAY['aips_read', 'aips_insert', 'aips_update', 'aips_delete', 'aips_maint_read', 'aips_maint_delete',
                                       'aips_live_read', 'aips_live_insert', 'aips_live_update', 'aips_session_owner_read', 'aips_session_owner_update'])
              AND polrelid IN (SELECT c.oid FROM pg_class c WHERE c.relnamespace = 'ai_prism'::regnamespace) LOOP
    EXECUTE format('DROP POLICY %I ON %s', p.polname, p.t);
  END LOOP;
  DROP TRIGGER IF EXISTS aips_recipient_role_guard ON ai_prism.share_recipients;
  DROP TRIGGER IF EXISTS aips_share_guard ON ai_prism.shares;
  FOREACH t IN ARRAY ARRAY['chat_decks', 'chat_spreadsheets', 'chat_documents', 'chat_images'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS aips_artifact_guard ON ai_prism.%I', t);
    EXECUTE format('DROP TRIGGER IF EXISTS aips_artifact_share_cleanup ON ai_prism.%I', t);
  END LOOP;
END
$down$;

DROP FUNCTION IF EXISTS ai_prism.aips_artifact_share_cleanup();
DROP FUNCTION IF EXISTS ai_prism.aips_artifact_guard();
DROP FUNCTION IF EXISTS ai_prism.aips_share_guard();
DROP FUNCTION IF EXISTS ai_prism.aips_recipient_role_guard();
DROP FUNCTION IF EXISTS ai_prism.aips_artifact_in_session(text, bigint, bigint);
DROP FUNCTION IF EXISTS ai_prism.aip_my_live_artifact_ids(text, integer);
DROP FUNCTION IF EXISTS ai_prism.aip_my_live_session_ids(integer);
DROP FUNCTION IF EXISTS ai_prism.aip_share_rank(bigint);
DROP FUNCTION IF EXISTS ai_prism.aip_my_share_ids();
DROP FUNCTION IF EXISTS ai_prism.aip_share_valid(ai_prism.shares);
DROP FUNCTION IF EXISTS ai_prism.aip_sharing_on(text, text);

-- last: aip_share_valid(shares) has the table's row type in its signature, so it goes first of all the functions that read it
DROP TABLE IF EXISTS ai_prism.share_recipients;
DROP TABLE IF EXISTS ai_prism.shares;

-- aipj_session_guard back to the 0005 body (the trigger itself is 0005's and stays)
CREATE OR REPLACE FUNCTION ai_prism.aipj_session_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = ai_prism, pg_temp
  AS $fn$
BEGIN
  IF NEW.user_email IS DISTINCT FROM OLD.user_email THEN
    RAISE EXCEPTION 'chat_sessions.user_email cannot change' USING ERRCODE = '42501';
  END IF;
  IF OLD.project_id IS NOT NULL AND NEW.project_id IS DISTINCT FROM OLD.project_id
     AND coalesce(ai_prism.aip_project_rank(OLD.project_id), 0) < 2 THEN
    RAISE EXCEPTION 'moving a chat out of a project needs the manage role on it' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$fn$;
