-- 0044_agent_sharing (rollback): drops the share requests, the inbox and the sharing functions, and puts 0043's member-only rank functions and
-- plain read policies back (Studio agents, versions, members and runs stay). DATA LOSS: every share request and every notification.
-- Idempotent.
DROP POLICY IF EXISTS aipa_agent_audit_insert ON ai_prism.admin_audit;

DROP POLICY IF EXISTS aipsa_agent_read ON ai_prism.studio_agents;
CREATE POLICY aipsa_agent_read ON ai_prism.studio_agents FOR SELECT
  USING (owner_email = (SELECT lower(NULLIF(current_setting('app.user_email', true), ''))) OR id = ANY ((SELECT ai_prism.aip_my_agent_ids(1))::bigint[]));
DROP POLICY IF EXISTS aipsa_version_read ON ai_prism.studio_agent_versions;
CREATE POLICY aipsa_version_read ON ai_prism.studio_agent_versions FOR SELECT USING (id = ANY ((SELECT ai_prism.aip_my_agent_version_ids())::bigint[]));

CREATE OR REPLACE FUNCTION ai_prism.aip_my_agent_ids(min_rank int) RETURNS bigint[]
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = ai_prism, pg_temp
  AS $fn$
    WITH me AS (SELECT lower(NULLIF(current_setting('app.user_email', true), '')) AS e, ai_prism.aip_my_groups() AS gs),
    ranked AS (
      SELECT a.id, 3 AS r FROM ai_prism.studio_agents a, me WHERE me.e IS NOT NULL AND a.owner_email = me.e
      UNION ALL
      SELECT m.agent_id, CASE m.role WHEN 'editor' THEN 2 ELSE 1 END
        FROM ai_prism.studio_agent_members m, me
       WHERE me.e IS NOT NULL AND ((m.kind = 'user' AND m.principal = me.e) OR (m.kind = 'group' AND m.principal = ANY (me.gs)))
    )
    SELECT coalesce(array_agg(id ORDER BY id), '{}'::bigint[]) FROM (SELECT id FROM ranked GROUP BY id HAVING max(r) >= min_rank) x
  $fn$;
CREATE OR REPLACE FUNCTION ai_prism.aip_my_agent_version_ids() RETURNS bigint[]
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = ai_prism, pg_temp
  AS $fn$
    SELECT coalesce(array_agg(id ORDER BY id), '{}'::bigint[]) FROM (
      SELECT v.id FROM ai_prism.studio_agent_versions v WHERE v.agent_id = ANY (ai_prism.aip_my_agent_ids(2))
      UNION
      SELECT v.id FROM ai_prism.studio_agent_versions v JOIN ai_prism.studio_agents a ON a.id = v.agent_id AND v.version = a.published_version
       WHERE a.id = ANY (ai_prism.aip_my_agent_ids(1))
    ) x
  $fn$;

-- the read policies above no longer name agent_share_requests, so the tables can go
DROP TABLE IF EXISTS ai_prism.user_notifications;
DROP TABLE IF EXISTS ai_prism.agent_share_requests;
DROP FUNCTION IF EXISTS ai_prism.aip_admin_decide_agent_share(bigint, text, text, text);
DROP FUNCTION IF EXISTS ai_prism.aip_admin_requested_agent_ids();
DROP FUNCTION IF EXISTS ai_prism.aip_notify(text, text, jsonb);
DROP FUNCTION IF EXISTS ai_prism.aip_user_notifications_guard();
DROP FUNCTION IF EXISTS ai_prism.aip_agent_share_requests_guard();
DROP FUNCTION IF EXISTS ai_prism.aipa_agent_share_audit();
DROP FUNCTION IF EXISTS ai_prism.aip_actor_hash();
