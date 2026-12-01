-- 0030_live_sharing (ui-polish-r3 SH7, design §2 "Policies" as corrected by the SH5 architect review F1/F2): what live sharing needs on top
-- of 0027_shares so that a recipient's turn COMMITS and a role never exceeds what the admin allows.
--
-- 1. maxRole, in the database. aip_sharing_max_rank() reads app_settings['sharing'].maxRole (1 view, 2 edit, 3 manage; a missing row, a
--    wrong type or an unknown word reads as the default, manage, exactly as server/sharingPolicy.ts normalizeSharing does). The four rank
--    functions of 0027 (aip_share_rank, aip_my_live_session_ids, aip_my_live_artifact_ids) are replaced so every rank they compute is
--    LEAST(role rank, cap): lowering the cap lowers what every recipient can do at once, on every statement, not only on the next write
--    of the routes. The cap is read once per call (a subquery next to the identity), never per row.
-- 2. F1. Every turn writes through the post path, so a rank-2 poster must be able to UPDATE her own message row (insertOwnedMessage sets
--    variant_group on the row it just inserted), the chat's updated_at (the retention sweep and the sidebar order by it) and the chat's
--    chart_candidates. 0027 had UPDATE only at live(3), which dropped those writes silently. Two policies are added, both named
--    aips_live_post_update (the 0027 aips_live_update at live(3) stays as it is):
--      chat_sessions   UPDATE at live(2)
--      chat_messages   UPDATE at live(2) on the rows with sent_by = me (the stamp the database makes from the identity, 0009)
--    The policy lets the ROW through; the COLUMNS are the guard trigger's:
-- 3. aipj_session_guard (replaced; 0005 and 0027 rules kept) gains a per-rank column allowlist for a NON-creator of a PERSONAL chat, who can
--    only be there through a live share:
--        rank 2 (edit)    updated_at, chart_candidates
--        rank 3 (manage)  + title, system_prompt, model, enabled_tools
--        nobody but the creator: user_email, project_id, ephemeral, embedding, id, created_at
--    A project chat is untouched (its members keep what 0005 gave them; a live share never reaches one, D88).
-- 4. F2, the database side. A chat with a valid live share (not revoked, not expired) cannot be moved into a project: the creator would
--    cut the recipients off silently, and moving it out again would restore them. The route answers 409 live_shared first; this is the
--    backstop. The admin switch is NOT consulted (a share switched off today is back the day the admin turns live on).
--
-- Policies and functions are replaced by exact name; nothing is dropped by pattern. Idempotent (CREATE OR REPLACE, drop + create by name).
-- DDL only.

CREATE OR REPLACE FUNCTION ai_prism.aip_sharing_max_rank() RETURNS integer
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = ai_prism, pg_temp
  AS $fn$
    SELECT coalesce(
      (SELECT CASE s.value ->> 'maxRole' WHEN 'view' THEN 1 WHEN 'edit' THEN 2 WHEN 'manage' THEN 3 END
         FROM ai_prism.app_settings s WHERE s.key = 'sharing' AND jsonb_typeof(s.value) = 'object'),
      3)
  $fn$;

-- 1..3, the highest role of the caller on a VALID share, capped by maxRole; NULL for everybody else
CREATE OR REPLACE FUNCTION ai_prism.aip_share_rank(sid bigint) RETURNS integer
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = ai_prism, pg_temp
  AS $fn$
    SELECT max(LEAST(CASE r.role WHEN 'manage' THEN 3 WHEN 'edit' THEN 2 WHEN 'view' THEN 1 END, i.cap))
      FROM ai_prism.shares s
      JOIN ai_prism.share_recipients r ON r.share_id = s.id,
           (SELECT lower(NULLIF(current_setting('app.user_email', true), '')) AS me, ai_prism.aip_my_groups() AS gs, ai_prism.aip_sharing_max_rank() AS cap) i
     WHERE s.id = sid
       AND i.me IS NOT NULL
       AND ai_prism.aip_share_valid(s)
       AND ((r.kind = 'user' AND r.principal = i.me) OR (r.kind = 'group' AND r.principal = ANY (i.gs)))
  $fn$;

-- chats of valid LIVE CHAT shares where the caller's (capped) rank is at least `min_rank`
CREATE OR REPLACE FUNCTION ai_prism.aip_my_live_session_ids(min_rank integer) RETURNS bigint[]
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = ai_prism, pg_temp
  AS $fn$
    SELECT coalesce(array_agg(DISTINCT s.session_id ORDER BY s.session_id), '{}'::bigint[])
      FROM ai_prism.shares s
      JOIN ai_prism.share_recipients r ON r.share_id = s.id,
           (SELECT lower(NULLIF(current_setting('app.user_email', true), '')) AS me, ai_prism.aip_my_groups() AS gs, ai_prism.aip_sharing_max_rank() AS cap) i
     WHERE s.mode = 'live' AND s.kind = 'chat'
       AND i.me IS NOT NULL
       AND ai_prism.aip_share_valid(s)
       AND LEAST(CASE r.role WHEN 'manage' THEN 3 WHEN 'edit' THEN 2 WHEN 'view' THEN 1 END, i.cap) >= min_rank
       AND ((r.kind = 'user' AND r.principal = i.me) OR (r.kind = 'group' AND r.principal = ANY (i.gs)))
  $fn$;

-- artifacts of valid LIVE ARTIFACT shares of kind `akind` at (capped) rank >= `min_rank`
CREATE OR REPLACE FUNCTION ai_prism.aip_my_live_artifact_ids(akind text, min_rank integer) RETURNS bigint[]
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = ai_prism, pg_temp
  AS $fn$
    SELECT coalesce(array_agg(DISTINCT s.artifact_id ORDER BY s.artifact_id), '{}'::bigint[])
      FROM ai_prism.shares s
      JOIN ai_prism.share_recipients r ON r.share_id = s.id,
           (SELECT lower(NULLIF(current_setting('app.user_email', true), '')) AS me, ai_prism.aip_my_groups() AS gs, ai_prism.aip_sharing_max_rank() AS cap) i
     WHERE s.mode = 'live' AND s.kind = 'artifact' AND s.artifact_kind = akind
       AND i.me IS NOT NULL
       AND ai_prism.aip_share_valid(s)
       AND LEAST(CASE r.role WHEN 'manage' THEN 3 WHEN 'edit' THEN 2 WHEN 'view' THEN 1 END, i.cap) >= min_rank
       AND ((r.kind = 'user' AND r.principal = i.me) OR (r.kind = 'group' AND r.principal = ANY (i.gs)))
  $fn$;

-- the guard: 0005 (user_email never changes; leaving a project needs manage) + 0027 (only the creator files a personal chat under a
-- project) + SH7 (a per-rank column allowlist for a live recipient; a chat with a valid live share stays out of projects)
CREATE OR REPLACE FUNCTION ai_prism.aipj_session_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = ai_prism, pg_temp
  AS $fn$
DECLARE
  me constant text := lower(NULLIF(current_setting('app.user_email', true), ''));
  live_rank integer;
  allowed text[];
BEGIN
  IF NEW.user_email IS DISTINCT FROM OLD.user_email THEN
    RAISE EXCEPTION 'chat_sessions.user_email cannot change' USING ERRCODE = '42501';
  END IF;
  IF OLD.project_id IS NOT NULL AND NEW.project_id IS DISTINCT FROM OLD.project_id
     AND coalesce(ai_prism.aip_project_rank(OLD.project_id), 0) < 2 THEN
    RAISE EXCEPTION 'moving a chat out of a project needs the manage role on it' USING ERRCODE = '42501';
  END IF;
  IF OLD.project_id IS NULL AND NEW.project_id IS NOT NULL
     AND lower(OLD.user_email) IS DISTINCT FROM me THEN
    RAISE EXCEPTION 'only the creator of a chat moves it into a project' USING ERRCODE = '42501';
  END IF;
  -- F2: a chat with a valid live share is not filed under a project (the creator's own statement; the route says 409 live_shared).
  -- It is decided UNDER A LOCK on the chat row, the same one a live share takes when it is created (aips_live_share_chat_lock below): a
  -- concurrent attach and share are serialized, the second one sees the first one's committed result, and the chat ends with exactly one
  -- access model. The lock comes first and the check second, so the check reads a snapshot taken after the other transaction committed.
  IF OLD.project_id IS NULL AND NEW.project_id IS NOT NULL THEN
    PERFORM 1 FROM ai_prism.chat_sessions c WHERE c.id = OLD.id FOR UPDATE;
  END IF;
  IF OLD.project_id IS NULL AND NEW.project_id IS NOT NULL
     AND EXISTS (SELECT 1 FROM ai_prism.shares s WHERE s.session_id = OLD.id AND s.mode = 'live' AND s.revoked_at IS NULL AND s.expires_at > now()) THEN
    RAISE EXCEPTION 'a chat with a live share cannot be moved into a project: revoke the share first (live_shared)' USING ERRCODE = '23514';
  END IF;
  -- F1: a non-creator of a personal chat is a live recipient; each rank changes only its own columns
  IF OLD.project_id IS NULL AND me IS NOT NULL AND lower(OLD.user_email) IS DISTINCT FROM me THEN
    live_rank := CASE WHEN OLD.id = ANY (ai_prism.aip_my_live_session_ids(3)) THEN 3
                 WHEN OLD.id = ANY (ai_prism.aip_my_live_session_ids(2)) THEN 2
                 ELSE 0 END;
    allowed := CASE live_rank WHEN 3 THEN ARRAY['updated_at', 'chart_candidates', 'title', 'system_prompt', 'model', 'enabled_tools']
                         WHEN 2 THEN ARRAY['updated_at', 'chart_candidates']
                         ELSE ARRAY[]::text[] END;
    IF (to_jsonb(NEW) - allowed) IS DISTINCT FROM (to_jsonb(OLD) - allowed) THEN
      RAISE EXCEPTION 'a live recipient may not change these columns of a chat at her rank (user_email, project_id, ephemeral and embedding are the creator''s)' USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END
$fn$;

-- F2, the other half: creating a LIVE share takes a shared lock on the chat row (it conflicts with the FOR UPDATE of the attach guard above) and then
-- reads the chat as it is NOW. A chat that is already in a project (an attach that committed first) refuses the share (D88: people join a project
-- chat through the project). The lock is held until the share's transaction ends, so an attach that starts meanwhile waits and then sees the share.
-- INVOKER: the sharer is the chat's creator and reads her own row; for anybody else the row is invisible, nothing is locked, and the insert policy refuses.
CREATE OR REPLACE FUNCTION ai_prism.aips_live_share_chat_lock() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = ai_prism, pg_temp
  AS $fn$
DECLARE
  pid bigint;
  found_row boolean;
BEGIN
  IF NEW.mode = 'live' THEN
    SELECT c.project_id INTO pid FROM ai_prism.chat_sessions c WHERE c.id = NEW.session_id FOR SHARE;
    found_row := FOUND;
    IF found_row AND pid IS NOT NULL THEN
      RAISE EXCEPTION 'a chat in a project cannot be shared live: add people to the project instead (use_project_membership)' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END
$fn$;
DROP TRIGGER IF EXISTS aips_live_share_chat_lock ON ai_prism.shares;
CREATE TRIGGER aips_live_share_chat_lock BEFORE INSERT ON ai_prism.shares
  FOR EACH ROW EXECUTE FUNCTION ai_prism.aips_live_share_chat_lock();

DO $up$
DECLARE
  me constant text :='NULLIF(current_setting(''app.user_email'', true), '''')';
  live2 constant text := '(SELECT ai_prism.aip_my_live_session_ids(2))::bigint[]';
BEGIN
  DROP POLICY IF EXISTS aips_live_post_update ON ai_prism.chat_sessions;
  DROP POLICY IF EXISTS aips_live_post_update ON ai_prism.chat_messages;
  EXECUTE 'CREATE POLICY aips_live_post_update ON ai_prism.chat_sessions FOR UPDATE USING (id = ANY (' || live2 || ')) WITH CHECK (id = ANY (' || live2 || '))';
  EXECUTE 'CREATE POLICY aips_live_post_update ON ai_prism.chat_messages FOR UPDATE '
    'USING (session_id = ANY (' || live2 || ') AND sent_by = ' || me || ') WITH CHECK (session_id = ANY (' || live2 || ') AND sent_by = ' || me || ')';
END
$up$;
