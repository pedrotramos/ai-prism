-- 0026_artifact_audit (ui-polish-r3 SH3, design P3): the audit row of an artifact delete.
--
-- Why: DELETE /api/artifacts/:kind/:id (the Artifacts tab) records `artifact.delete` in admin_audit INSIDE the transaction of the
-- delete, as the signed-in user (the same shape as the project.* rows of 0020: the table admits an admin or the sweep, nobody else).
-- Without a policy for it a user's delete could not be traced, or the audit write would have to run outside the transaction.
--
-- What: one INSERT policy, aipa_artifact_audit_insert (family aipa_, like 0020's aipa_project_audit_insert: neither 0003 'aip\_%',
-- 0007 'aipr\_%', 0008 'aipj\_%' nor the share tables' later 'aips\_%' drops it). WITH CHECK, all of it:
--   * an identified caller and exactly the action 'artifact.delete';
--   * a STRICT target 'artifact:<deck|spreadsheet|document|image>:<digits>' naming a row that exists NOW, that the caller authored and
--     whose chat is his (the delete's own rule). The audit row is written BEFORE the delete, in the same transaction, so the row is
--     still there; the cast to bigint sits inside a CASE so it never runs on a malformed target;
--   * details of at most 2048 bytes (the policy cannot read content, but it stops the trail being stuffed).
-- Nobody reads, updates or deletes these rows but the existing admin policies (the table stays append-only for the app role).
-- Known residual (as in 0020): actor_hash is an HMAC with an app-held key and cannot be checked in the database.
--
-- DDL only, idempotent.
DROP POLICY IF EXISTS aipa_artifact_audit_insert ON ai_prism.admin_audit;
CREATE POLICY aipa_artifact_audit_insert ON ai_prism.admin_audit FOR INSERT
  WITH CHECK (
    NULLIF(current_setting('app.user_email', true), '') IS NOT NULL
    AND action = 'artifact.delete'
    AND pg_column_size(details) <= 2048
    AND CASE WHEN target ~ '^artifact:(deck|spreadsheet|document|image):[0-9]{1,18}$'
             THEN CASE split_part(target, ':', 2)
                    WHEN 'deck' THEN EXISTS (SELECT 1 FROM ai_prism.chat_decks a JOIN ai_prism.chat_sessions s ON s.id = a.session_id
                                              WHERE a.id = split_part(target, ':', 3)::bigint
                                                AND a.user_email = NULLIF(current_setting('app.user_email', true), '')
                                                AND s.user_email = NULLIF(current_setting('app.user_email', true), ''))
                    WHEN 'spreadsheet' THEN EXISTS (SELECT 1 FROM ai_prism.chat_spreadsheets a JOIN ai_prism.chat_sessions s ON s.id = a.session_id
                                              WHERE a.id = split_part(target, ':', 3)::bigint
                                                AND a.user_email = NULLIF(current_setting('app.user_email', true), '')
                                                AND s.user_email = NULLIF(current_setting('app.user_email', true), ''))
                    WHEN 'document' THEN EXISTS (SELECT 1 FROM ai_prism.chat_documents a JOIN ai_prism.chat_sessions s ON s.id = a.session_id
                                              WHERE a.id = split_part(target, ':', 3)::bigint
                                                AND a.user_email = NULLIF(current_setting('app.user_email', true), '')
                                                AND s.user_email = NULLIF(current_setting('app.user_email', true), ''))
                    ELSE EXISTS (SELECT 1 FROM ai_prism.chat_images a JOIN ai_prism.chat_sessions s ON s.id = a.session_id
                                              WHERE a.id = split_part(target, ':', 3)::bigint
                                                AND a.user_email = NULLIF(current_setting('app.user_email', true), '')
                                                AND s.user_email = NULLIF(current_setting('app.user_email', true), ''))
                  END
             ELSE false END
  );
