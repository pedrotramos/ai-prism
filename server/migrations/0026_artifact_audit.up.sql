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
--      * The actor is derived from the identity the database already uses for row access (app.user_email), never from a value the
--        caller chooses (QA r2: a caller could name another user). The scheme is the app's (server/audit.ts auditHash): the unsalted
--        sha256 of the lowercased e-mail, first 12 hex, when no key is configured; 'h2:' + a keyed HMAC when it is. The database
--        cannot compute the keyed one (the key is an app secret, never sent to the database), so: the trigger ALWAYS computes the
--        unsalted value itself from app.user_email and uses it, EXCEPT when the app supplies app.artifact_audit_actor in the keyed
--        'h2:<12 hex>' form, which is taken as is. A supplied value in any other shape is ignored. So a caller cannot attribute a
--        delete to another user by the unsalted scheme (the database overrides it), and cannot by the keyed one without the key.
--        Residual: the keyed value is trusted from the app, the same boundary as app.user_email itself (both are set by the app on
--        the shared role; a caller that can set them can already act as that user). The row is written only when the transaction
--        carries an identity AND the app named the actor (the delete went through DELETE /api/artifacts); a delete that did not
--        (the chat's own delete cascading to its artifacts, the retention sweep) writes no row: a cascade is not an artifact.delete.
--      * admin_audit is FORCE row level security, so the function (running as the table owner) needs a policy of its own:
--        aipa_artifact_audit_insert admits ONLY that action, a strict target, details <= 2 KB, and only from inside a trigger run
--        by a SECURITY DEFINER function (pg_trigger_depth() > 0 and current_user <> session_user). The app role, whose
--        current_user is its session_user and which owns no trigger, cannot satisfy it: a direct INSERT is refused. The previous
--        version of this policy (user INSERT of an existing artifact) is replaced.
--      Known residual (as 0020): actor_hash is trusted from the app, which is the only writer that can set the transaction setting.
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
  actor text := NULLIF(current_setting('app.artifact_audit_actor', true), '');
BEGIN
  IF NULLIF(current_setting('app.user_email', true), '') IS NULL OR actor IS NULL THEN
    RETURN NULL;
  END IF;
  IF actor !~ '^h2:[0-9a-f]{12}$' THEN
    -- the unsalted scheme is derived here from the identity the database trusts, whatever the caller supplied
    actor := substr(encode(sha256(convert_to(lower(btrim(current_setting('app.user_email', true))), 'UTF8')), 'hex'), 1, 12);
  END IF;
  INSERT INTO ai_prism.admin_audit (actor_hash, action, target, details)
  VALUES (actor, 'artifact.delete', 'artifact:' || TG_ARGV[0] || ':' || OLD.id::text, '{}'::jsonb);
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
