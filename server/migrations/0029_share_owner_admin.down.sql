-- 0029_share_owner_admin down: drops the two source-owner policies and the two admin functions (by exact name) and restores
-- aips_share_guard and aipa_share_audit_insert to their 0027 bodies. Touches no data. Idempotent.

DROP POLICY IF EXISTS aipa_share_audit_insert ON ai_prism.admin_audit;
CREATE POLICY aipa_share_audit_insert ON ai_prism.admin_audit FOR INSERT
  WITH CHECK (
    NULLIF(current_setting('app.user_email', true), '') IS NOT NULL
    AND action IN ('share.create', 'share.recipient_add', 'share.recipient_role', 'share.recipient_remove', 'share.leave',
                   'share.expiry_change', 'share.revoke', 'share.fork', 'share.view', 'share.denied')
    AND pg_column_size(details) <= 2048
    AND CASE WHEN target = 'share:none' THEN true
             WHEN target ~ '^share:[0-9]{1,18}$'
               THEN coalesce((SELECT s.created_by = lower(NULLIF(current_setting('app.user_email', true), '')) OR s.id = ANY ((SELECT ai_prism.aip_my_share_ids())::bigint[])
                                FROM ai_prism.shares s WHERE s.id = substring(target from 7)::bigint), false)
             ELSE false END
  );

DROP POLICY IF EXISTS aips_source_owner_read ON ai_prism.shares;
DROP POLICY IF EXISTS aips_source_owner_revoke ON ai_prism.shares;
DROP FUNCTION IF EXISTS ai_prism.aip_admin_list_shares(integer, timestamptz, bigint);
DROP FUNCTION IF EXISTS ai_prism.aip_admin_revoke_share(bigint);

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
  RETURN NEW;
END
$fn$;
