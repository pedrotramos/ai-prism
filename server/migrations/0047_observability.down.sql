-- 0047_observability (rollback): drops the five new functions, the five aipo_definer_read policies and the period indexes, and gives back
-- 0029's aip_admin_list_shares / aip_admin_revoke_share with their 0031 bodies (a NULL expiry means "never"). The widened
-- user_notifications_kind_check stays: narrowing it would fail on any 'share.revoked' row, and a down never touches rows. Roll the code
-- back first. Idempotent.
DROP FUNCTION IF EXISTS ai_prism.aip_admin_activity_days(date, date, text);
DROP FUNCTION IF EXISTS ai_prism.aip_admin_activity_breakdown(date, date, text, text);
DROP FUNCTION IF EXISTS ai_prism.aip_admin_first_artifact_version();
DROP FUNCTION IF EXISTS ai_prism.aip_admin_list_shares_v2(int, timestamptz, bigint, text, text);
DROP FUNCTION IF EXISTS ai_prism.aip_admin_revoke_share_v2(bigint, text, text, jsonb);

DROP POLICY IF EXISTS aipo_definer_read ON ai_prism.chat_sessions;
DROP POLICY IF EXISTS aipo_definer_read ON ai_prism.chat_messages;
DROP POLICY IF EXISTS aipo_definer_read ON ai_prism.chat_tool_calls;
DROP POLICY IF EXISTS aipo_definer_read ON ai_prism.artifact_versions;
DROP POLICY IF EXISTS aipo_definer_read ON ai_prism.share_versions;

DROP INDEX IF EXISTS ai_prism.idx_chat_sessions_created_at;
DROP INDEX IF EXISTS ai_prism.idx_chat_messages_created_at;
DROP INDEX IF EXISTS ai_prism.idx_chat_tool_calls_created_at;
DROP INDEX IF EXISTS ai_prism.idx_artifact_versions_created_at;
DROP INDEX IF EXISTS ai_prism.idx_admin_audit_action_target;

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
       AND s.revoked_at IS NULL AND (s.expires_at IS NULL OR s.expires_at > now())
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
