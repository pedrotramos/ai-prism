-- 0026_artifact_audit (ui-polish-r3 SH3, design P3): who may delete an artifact, and the unforgeable audit row of the delete.
--
-- D83: "Só o owner pode apagar o chat / artefato": the OWNER of an artifact is the creator of its source chat, whoever authored the
-- artifact (a project member's deck in the creator's chat is the creator's to delete). Two parts, both enforced in the database:
--
-- 1. aips_session_owner_delete (permissive, FOR DELETE, on chat_decks, chat_spreadsheets, chat_documents, chat_images): a row may be
--    deleted by the creator of its chat (chat_sessions.user_email = the caller). Until now only the AUTHOR could (aip_owner,
--    0003). The name is the one the share migration (SH5) reuses; it drops and recreates it, so the two agree. Reading is already
--    open to the creator (aip_owner on his own chats, aipj_member_read on project chats); no update or read policy is added here.
--
-- 1b. aips_owner_delete_gate (RESTRICTIVE, FOR DELETE, same four tables): permissive policies OR together, so 1 alone leaves the
--    author's own aip_owner (0003) path open: a project member could delete, with app-role SQL, the artifact he made in another
--    member's chat (QA r2). The restrictive gate ANDs with every permissive policy: only the creator of the chat deletes. The chat's
--    own delete (and the retention sweep) cascade through the foreign key, which row-level security does not intercept. Same name and
--    predicate SH5's 0027 uses; it drops and recreates it, so the two agree.
--
-- 2. The `artifact.delete` audit row is written BY THE DATABASE, from an AFTER DELETE trigger, not by a user INSERT. A user
--    INSERT policy can only check that the named artifact exists, so it let a caller append "artifact X was deleted" while X was
--    still there (QA r1). The trigger writes the row only for a row that was really deleted, in the same transaction, so a
--    rolled-back delete leaves no row and a row cannot exist without its delete.
--      * ai_prism.aipa_artifact_deleted() is SECURITY DEFINER with a pinned search_path, EXECUTE revoked from PUBLIC. It stores
--        counts and kinds only: the target 'artifact:<kind>:<id>', details '{}' (never a title or an e-mail).
--      * The actor is ALWAYS derived by the trigger from app.user_email, the identity the database already uses for row access;
--        no caller-supplied value ever reaches actor_hash (QA r2: a caller could name another user; QA r3: it could replay another
--        user's keyed 'h2:' hash, readable through the admin read policy of 0007). The scheme is the unkeyed one of audit.ts userHash:
--        first 12 hex of sha256(lower(btrim(e-mail))). The keyed HMAC of the app's other audit rows cannot be computed in the
--        database (the key is an app secret that must not travel in a setting), so this event uses the unkeyed form; the actor is
--        therefore exactly as strong as app.user_email, whose trust boundary it shares (both are set by the app on the shared role).
--        app.artifact_audit_actor is only the MARKER that the delete went through DELETE /api/artifacts (any non-empty value; its
--        content is never stored). A delete that did not set it (the chat's own delete cascading to its artifacts, the retention
--        sweep) writes no row: a cascade is not an artifact.delete. No identity (app.user_email) writes no row either.
--      * admin_audit is FORCE row level security, so the function (running as the table owner) needs a policy of its own:
--        aipa_artifact_audit_insert admits ONLY that action, a strict target, details <= 2 KB, and only from inside a trigger run
--        by a SECURITY DEFINER function (pg_trigger_depth() > 0 and current_user <> session_user). The app role, whose
--        current_user is its session_user and which owns no trigger, cannot satisfy it: a direct INSERT is refused. The previous
--        version of this policy (user INSERT of an existing artifact) is replaced.
--      Known residual: the actor is as trustworthy as app.user_email (app-set on the shared role), and the marker is app-set too.
--
-- DDL only (after 0003 a migration never touches rows), idempotent. Policy prefixes: aips_ (shares family, dropped by no earlier
-- bulk drop: 0003 'aip\_%' needs the underscore right after 'aip') and aipa_ (admin_audit family, as 0020).
DO $up$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['chat_decks', 'chat_spreadsheets', 'chat_documents', 'chat_images'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS aips_session_owner_delete ON ai_prism.%I', t);
    EXECUTE format(
      'CREATE POLICY aips_session_owner_delete ON ai_prism.%I FOR DELETE USING (EXISTS (SELECT 1 FROM ai_prism.chat_sessions s '
      'WHERE s.id = %I.session_id AND s.user_email = NULLIF(current_setting(''app.user_email'', true), '''')))', t, t);
  END LOOP;
END
$up$;

CREATE OR REPLACE FUNCTION ai_prism.aipa_artifact_deleted() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = ai_prism, pg_temp AS $fn$
DECLARE
  me text := NULLIF(current_setting('app.user_email', true), '');
BEGIN
  IF me IS NULL OR NULLIF(current_setting('app.artifact_audit_actor', true), '') IS NULL THEN
    RETURN NULL;
  END IF;
  INSERT INTO ai_prism.admin_audit (actor_hash, action, target, details)
  VALUES (substr(encode(sha256(convert_to(lower(btrim(me)), 'UTF8')), 'hex'), 1, 12), 'artifact.delete', 'artifact:' || TG_ARGV[0] || ':' || OLD.id::text, '{}'::jsonb);
  RETURN NULL;
END
$fn$;
REVOKE ALL ON FUNCTION ai_prism.aipa_artifact_deleted() FROM PUBLIC;

DROP TRIGGER IF EXISTS aipa_artifact_deleted ON ai_prism.chat_decks;
CREATE TRIGGER aipa_artifact_deleted AFTER DELETE ON ai_prism.chat_decks FOR EACH ROW EXECUTE FUNCTION ai_prism.aipa_artifact_deleted('deck');
DROP TRIGGER IF EXISTS aipa_artifact_deleted ON ai_prism.chat_spreadsheets;
CREATE TRIGGER aipa_artifact_deleted AFTER DELETE ON ai_prism.chat_spreadsheets FOR EACH ROW EXECUTE FUNCTION ai_prism.aipa_artifact_deleted('spreadsheet');
DROP TRIGGER IF EXISTS aipa_artifact_deleted ON ai_prism.chat_documents;
CREATE TRIGGER aipa_artifact_deleted AFTER DELETE ON ai_prism.chat_documents FOR EACH ROW EXECUTE FUNCTION ai_prism.aipa_artifact_deleted('document');
DROP TRIGGER IF EXISTS aipa_artifact_deleted ON ai_prism.chat_images;
CREATE TRIGGER aipa_artifact_deleted AFTER DELETE ON ai_prism.chat_images FOR EACH ROW EXECUTE FUNCTION ai_prism.aipa_artifact_deleted('image');

DO $gate$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['chat_decks', 'chat_spreadsheets', 'chat_documents', 'chat_images'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS aips_owner_delete_gate ON ai_prism.%I', t);
    EXECUTE format(
      'CREATE POLICY aips_owner_delete_gate ON ai_prism.%I AS RESTRICTIVE FOR DELETE USING (EXISTS (SELECT 1 FROM ai_prism.chat_sessions s '
      'WHERE s.id = %I.session_id AND s.user_email = NULLIF(current_setting(''app.user_email'', true), '''')))', t, t);
  END LOOP;
END
$gate$;

DROP POLICY IF EXISTS aipa_artifact_audit_insert ON ai_prism.admin_audit;
CREATE POLICY aipa_artifact_audit_insert ON ai_prism.admin_audit FOR INSERT
  WITH CHECK (
    action = 'artifact.delete'
    AND pg_trigger_depth() > 0
    AND current_user <> session_user
    AND target ~ '^artifact:(deck|spreadsheet|document|image):[0-9]{1,18}$'
    AND pg_column_size(details) <= 2048
  );
