-- 0029_share_owner_admin (ui-polish-r3 SH6, arch review of SH5: #10 and F3): who besides a share's creator may see or revoke it.
--
--   F3  The CREATOR of a chat sees and revokes a snapshot of it that somebody else created (a project manager snapshotting a project
--       chat). aips_read / aips_update of 0027 key on created_by, which left the chat's creator out (R3: "only the owner revokes").
--         aips_source_owner_read     SELECT shares whose chat the caller created (metadata plus the snapshot: her own chat's content)
--         aips_source_owner_revoke   UPDATE of those shares; aips_share_guard (replaced below) lets a non-creator change revoked_at ONLY
--                                    (never expires_at: the expiry stays with the share's creator)
--   #10 The admin card lists and revokes every active share WITHOUT any admin policy on `shares`: row-level security cannot hide a
--       column, so an admin SELECT policy would hand admins the `snapshot` content. Two SECURITY DEFINER functions instead (owned by the
--       table owner, pinned search_path), both gated on the app's admin flag (app.is_admin, the one admin gate the database has since
--       0007: app_admins holds only the EXTRA admins, the owner and group admins are resolved by the app) and an identity:
--         aip_admin_list_shares(limit, before_at, before_id)   metadata columns ONLY (no title, no token, no snapshot, no data_sources),
--                                                              active shares, newest first, keyset page of at most 101 rows
--         aip_admin_revoke_share(id)                           writes revoked_at only, through aips_share_guard; true when a row changed
--       Without the flag (or without an identity) the list is empty and the revoke changes nothing. The route writes the audit row
--       share.revoke {by:'admin'} in the same transaction.
--       The audit row of HER revoke must be admitted: aipa_share_audit_insert (0027) names a share only for its creator and its
--       recipients, so it is replaced below with ONE added branch: the creator of the share's chat may name that share in a
--       `share.revoke` row and in no other action (QA r1: an unconditional branch let her forge share.create, share.view... for a
--       manager's share). Every other action keeps the 0027 predicate exactly. A refused write of hers (share.denied) is therefore
--       not admitted for such a share; the route writes that row best effort and only logs a failure.
-- DDL only; idempotent (drop by EXACT name, then create).

DROP POLICY IF EXISTS aips_source_owner_read ON ai_prism.shares;
CREATE POLICY aips_source_owner_read ON ai_prism.shares FOR SELECT
  USING (session_id IN (SELECT c.id FROM ai_prism.chat_sessions c
                         WHERE lower(c.user_email) = lower(NULLIF(current_setting('app.user_email', true), ''))));

DROP POLICY IF EXISTS aips_source_owner_revoke ON ai_prism.shares;
CREATE POLICY aips_source_owner_revoke ON ai_prism.shares FOR UPDATE
  USING (session_id IN (SELECT c.id FROM ai_prism.chat_sessions c
                         WHERE lower(c.user_email) = lower(NULLIF(current_setting('app.user_email', true), ''))))
  WITH CHECK (session_id IN (SELECT c.id FROM ai_prism.chat_sessions c
                              WHERE lower(c.user_email) = lower(NULLIF(current_setting('app.user_email', true), ''))));

-- 0027's guard, plus: an identified caller who is not the share's creator changes revoked_at and nothing else (no expiry change).
-- A statement without an identity (maintenance, tests as the owner) is unaffected, as before.
CREATE OR REPLACE FUNCTION ai_prism.aips_share_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = ai_prism, pg_temp
  AS $fn$
BEGIN
  IF (NEW.id, NEW.token, NEW.mode, NEW.kind, NEW.session_id, NEW.artifact_kind, NEW.artifact_id, NEW.title, NEW.created_by, NEW.created_at,
      NEW.include_tool_payloads, NEW.data_sources, NEW.snapshot, NEW.snapshot_bytes)
     IS DISTINCT FROM
     (OLD.id, OLD.token, OLD.mode, OLD.kind, OLD.session_id, OLD.artifact_kind, OLD.artifact_id, OLD.title, OLD.created_by, OLD.created_at,
      OLD.include_tool_payloads, OLD.data_sources, OLD.snapshot, OLD.snapshot_bytes) THEN
    RAISE EXCEPTION 'a share changes only its expiry and its revocation' USING ERRCODE = '42501';
  END IF;
  IF OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at THEN
    RAISE EXCEPTION 'a revoked share cannot be revoked again or restored' USING ERRCODE = '42501';
  END IF;
  IF NEW.expires_at IS DISTINCT FROM OLD.expires_at
     AND NULLIF(current_setting('app.user_email', true), '') IS NOT NULL
     AND lower(current_setting('app.user_email', true)) IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'only the share''s creator changes its expiry' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$fn$;

DROP FUNCTION IF EXISTS ai_prism.aip_admin_list_shares(integer, timestamptz, bigint);
CREATE FUNCTION ai_prism.aip_admin_list_shares(p_limit integer DEFAULT 50, p_before_at timestamptz DEFAULT NULL, p_before_id bigint DEFAULT NULL)
  RETURNS TABLE (id bigint, mode text, kind text, artifact_kind text, created_by text, created_at timestamptz, expires_at timestamptz, recipients integer)
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = ai_prism, pg_temp
  AS $fn$
    SELECT s.id, s.mode, s.kind, s.artifact_kind, s.created_by, s.created_at, s.expires_at,
           (SELECT count(*)::int FROM ai_prism.share_recipients r WHERE r.share_id = s.id)
      FROM ai_prism.shares s
     WHERE coalesce(current_setting('app.is_admin', true), '') = 'on'
       AND NULLIF(current_setting('app.user_email', true), '') IS NOT NULL
       AND s.revoked_at IS NULL AND s.expires_at > now()
       AND (p_before_at IS NULL OR p_before_id IS NULL OR (s.created_at, s.id) < (p_before_at, p_before_id))
     ORDER BY s.created_at DESC, s.id DESC
     LIMIT least(greatest(coalesce(p_limit, 50), 1), 101)
  $fn$;

DROP FUNCTION IF EXISTS ai_prism.aip_admin_revoke_share(bigint);
CREATE FUNCTION ai_prism.aip_admin_revoke_share(sid bigint) RETURNS boolean
  LANGUAGE sql VOLATILE SECURITY DEFINER
  SET search_path = ai_prism, pg_temp
  AS $fn$
    WITH u AS (
      UPDATE ai_prism.shares SET revoked_at = now()
       WHERE id = sid AND revoked_at IS NULL
         AND coalesce(current_setting('app.is_admin', true), '') = 'on'
         AND NULLIF(current_setting('app.user_email', true), '') IS NOT NULL
      RETURNING 1)
    SELECT EXISTS (SELECT 1 FROM u)
  $fn$;

-- 0027's audit policy plus: the creator of the share's chat may name the share in a `share.revoke` row (her own revoke) and in no other action
DROP POLICY IF EXISTS aipa_share_audit_insert ON ai_prism.admin_audit;
CREATE POLICY aipa_share_audit_insert ON ai_prism.admin_audit FOR INSERT
  WITH CHECK (
    NULLIF(current_setting('app.user_email', true), '') IS NOT NULL
    AND action IN ('share.create', 'share.recipient_add', 'share.recipient_role', 'share.recipient_remove', 'share.leave',
                   'share.expiry_change', 'share.revoke', 'share.fork', 'share.view', 'share.denied')
    AND pg_column_size(details) <= 2048
    AND CASE WHEN target = 'share:none' THEN true
             WHEN target ~ '^share:[0-9]{1,18}$'
               THEN coalesce((SELECT s.created_by = lower(NULLIF(current_setting('app.user_email', true), ''))
                                     OR s.id = ANY ((SELECT ai_prism.aip_my_share_ids())::bigint[])
                                     OR (admin_audit.action = 'share.revoke'
                                         AND s.session_id IN (SELECT c.id FROM ai_prism.chat_sessions c
                                                               WHERE lower(c.user_email) = lower(NULLIF(current_setting('app.user_email', true), ''))))
                                FROM ai_prism.shares s WHERE s.id = substring(target from 7)::bigint), false)
             ELSE false END
  );
