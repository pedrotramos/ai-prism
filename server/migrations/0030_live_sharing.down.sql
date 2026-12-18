-- 0030_live_sharing down: gives 0027 its rank functions and its session guard back (their 0027 bodies, verbatim) and drops, BY EXACT NAME, the
-- two F1 policies and the maxRole cap. Nothing else is touched: every other policy, trigger and function of 0003 / 0005 / 0008 / 0026 / 0027
-- stays. After this a live editor's turn no longer commits (her UPDATE of updated_at and chart_candidates matches no row): live sharing is
-- dormant again. Idempotent (IF EXISTS, CREATE OR REPLACE). Order: the policies first (they name functions this file replaces), then the bodies.
DROP TRIGGER IF EXISTS aips_live_share_chat_lock ON ai_prism.shares;
DROP FUNCTION IF EXISTS ai_prism.aips_live_share_chat_lock();
DROP POLICY IF EXISTS aips_live_post_update ON ai_prism.chat_sessions;
DROP POLICY IF EXISTS aips_live_post_update ON ai_prism.chat_messages;

CREATE OR REPLACE FUNCTION ai_prism.aip_share_rank(sid bigint) RETURNS integer
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = ai_prism, pg_temp
  AS $fn$
    SELECT max(CASE r.role WHEN 'manage' THEN 3 WHEN 'edit' THEN 2 WHEN 'view' THEN 1 END)
      FROM ai_prism.shares s
      JOIN ai_prism.share_recipients r ON r.share_id = s.id,
           (SELECT lower(NULLIF(current_setting('app.user_email', true), '')) AS me, ai_prism.aip_my_groups() AS gs) i
     WHERE s.id = sid
       AND i.me IS NOT NULL
       AND ai_prism.aip_share_valid(s)
       AND ((r.kind = 'user' AND r.principal = i.me) OR (r.kind = 'group' AND r.principal = ANY (i.gs)))
  $fn$;

CREATE OR REPLACE FUNCTION ai_prism.aip_my_live_session_ids(min_rank integer) RETURNS bigint[]
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = ai_prism, pg_temp
  AS $fn$
    SELECT coalesce(array_agg(DISTINCT s.session_id ORDER BY s.session_id), '{}'::bigint[])
      FROM ai_prism.shares s
      JOIN ai_prism.share_recipients r ON r.share_id = s.id,
           (SELECT lower(NULLIF(current_setting('app.user_email', true), '')) AS me, ai_prism.aip_my_groups() AS gs) i
     WHERE s.mode = 'live' AND s.kind = 'chat'
       AND i.me IS NOT NULL
       AND ai_prism.aip_share_valid(s)
       AND (CASE r.role WHEN 'manage' THEN 3 WHEN 'edit' THEN 2 WHEN 'view' THEN 1 END) >= min_rank
       AND ((r.kind = 'user' AND r.principal = i.me) OR (r.kind = 'group' AND r.principal = ANY (i.gs)))
  $fn$;

CREATE OR REPLACE FUNCTION ai_prism.aip_my_live_artifact_ids(akind text, min_rank integer) RETURNS bigint[]
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = ai_prism, pg_temp
  AS $fn$
    SELECT coalesce(array_agg(DISTINCT s.artifact_id ORDER BY s.artifact_id), '{}'::bigint[])
      FROM ai_prism.shares s
      JOIN ai_prism.share_recipients r ON r.share_id = s.id,
           (SELECT lower(NULLIF(current_setting('app.user_email', true), '')) AS me, ai_prism.aip_my_groups() AS gs) i
     WHERE s.mode = 'live' AND s.kind = 'artifact' AND s.artifact_kind = akind
       AND i.me IS NOT NULL
       AND ai_prism.aip_share_valid(s)
       AND (CASE r.role WHEN 'manage' THEN 3 WHEN 'edit' THEN 2 WHEN 'view' THEN 1 END) >= min_rank
       AND ((r.kind = 'user' AND r.principal = i.me) OR (r.kind = 'group' AND r.principal = ANY (i.gs)))
  $fn$;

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
  IF OLD.project_id IS NULL AND NEW.project_id IS NOT NULL
     AND lower(OLD.user_email) IS DISTINCT FROM lower(NULLIF(current_setting('app.user_email', true), '')) THEN
    RAISE EXCEPTION 'only the creator of a chat moves it into a project' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$fn$;

-- last: the rank functions above no longer call it
DROP FUNCTION IF EXISTS ai_prism.aip_sharing_max_rank();
