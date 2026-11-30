-- 0026_shares (ui-polish-r3 SH5, design §2 "Data model"): sharing a chat or an artifact with named people, in two modes.
--
--   snapshot  a frozen copy taken at share time (the default). ALWAYS view only (D87): the recipient reads the `shares` row and its
--             `snapshot` JSON and nothing of the source, so the source's tables need no snapshot policy at all.
--   live      the recipient follows the source while the share is valid, with a role per recipient (view 1, edit 2, manage 3).
--             DORMANT until a later PR sets app_settings['sharing'].live = 'on': every live function below returns '{}' while the
--             mode is off, so the database itself keeps it closed.
--
-- Tables      shares (a token, a mode, a source, the snapshot) and share_recipients (user or SCIM group, with a role).
-- Functions   (SECURITY DEFINER, STABLE, pinned search_path, owned by the table owner; each returns '{}' / NULL without an identity
--             or after a SCIM failure, the aip_my_groups rule of 0005)
--               aip_sharing_on(mode, kind)         the admin switches (app_settings['sharing']), read at every statement
--               aip_share_valid(shares)            not revoked, not expired, and its mode and kind switched on
--               aip_my_share_ids()                 valid shares the caller is a recipient of (user or group)
--               aip_share_rank(share_id)           1..3, the highest role of the caller on a valid share; NULL for none
--               aip_my_live_session_ids(min_rank)  chats of valid live CHAT shares where the caller's rank >= min_rank
--               aip_my_live_artifact_ids(kind, n)  artifacts of valid live ARTIFACT shares of that kind at rank >= n
--             The set form (ADR 0016): policies read `x = ANY ((SELECT fn(...))::bigint[])`, an InitPlan computed once per statement.
--             Deviation from the design text: aip_my_live_artifact_ids returns ONLY the artifacts of artifact shares. The artifacts of a
--             shared CHAT are matched by the policy itself (`session_id = ANY(live sessions)`), because a definer function reading
--             chat_decks etc. is bound by those tables' FORCE row-level security and would recurse into the very policy that calls it.
-- Policies    prefix aips_ (neither 0003's 'aip\_%' nor 0005/0008's 'aipj\_%' drop loops touch it):
--               shares / share_recipients     see the comments at each CREATE POLICY
--               chat_sessions, chat_messages, chat_compactions, chat_message_embeddings, chat_tool_calls, chat_genie_conversations,
--               usage_ledger, chat_decks, chat_spreadsheets, chat_documents, chat_images   live read / post / rewrite by rank
--               aips_session_owner_read / _update / _delete   the chat's owner reads, updates and deletes every artifact of her chat
--               aips_owner_delete_gate (RESTRICTIVE, DELETE on the four artifact tables)    only the chat's owner deletes an artifact
--             App admins get NO implicit access, the same as projects. The restrictive project gate of 0005 (aipj_project_gate) stays:
--             a live share never reaches a project chat (D88), whatever the rows say.
-- Triggers    aips_recipient_role_guard   a snapshot recipient is always 'view' (D87), for every writer, the owner included
--             aips_share_guard            a share changes only revoked_at (one way) and expires_at
--             aipj_session_guard          (replaced) a live manager may not move a personal chat into a project
--             aips_artifact_guard         an artifact's session and creator never change
--             aips_artifact_share_cleanup deleting an artifact deletes the shares that point at it (the cascade covers the chat)
--
-- shares and share_recipients are ENABLE without FORCE row-level security, like project_members (0005): the functions above read them
-- as the table owner and a FORCE policy on them would recurse. Every other role, the app role included, is bound by the policies.
-- DDL only (after 0003 a migration never touches rows); idempotent (IF NOT EXISTS, CREATE OR REPLACE, drop + create).

CREATE TABLE IF NOT EXISTS ai_prism.shares (
  id BIGSERIAL PRIMARY KEY,
  token TEXT NOT NULL UNIQUE CHECK (length(token) = 22),
  mode TEXT NOT NULL CHECK (mode IN ('snapshot', 'live')),
  kind TEXT NOT NULL CHECK (kind IN ('chat', 'artifact')),
  -- the chat, or the artifact's chat; deleting the chat deletes every share of it (snapshot and live)
  session_id BIGINT NOT NULL REFERENCES ai_prism.chat_sessions(id) ON DELETE CASCADE,
  artifact_kind TEXT CHECK (artifact_kind IN ('deck', 'spreadsheet', 'document', 'image')),
  artifact_id BIGINT,
  title TEXT NOT NULL CHECK (length(title) <= 300),
  -- the sharer, who owns the share (the source's owner; for a project chat, the project manager who snapshotted it)
  created_by TEXT NOT NULL CHECK (created_by <> '' AND created_by = lower(created_by)),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  include_tool_payloads BOOLEAN NOT NULL DEFAULT false,
  -- what the sharer acknowledged at share time: [{ kind, label, obo, count }] (kinds, labels and counts, never rows)
  data_sources JSONB NOT NULL DEFAULT '[]'::jsonb,
  snapshot JSONB,
  snapshot_bytes INTEGER,
  CHECK ((mode = 'snapshot') = (snapshot IS NOT NULL)),
  CHECK (mode = 'snapshot' OR include_tool_payloads = false),
  CHECK ((kind = 'chat') = (artifact_kind IS NULL AND artifact_id IS NULL))
);
CREATE INDEX IF NOT EXISTS idx_shares_created_by ON ai_prism.shares (created_by, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_shares_live_session ON ai_prism.shares (session_id) WHERE mode = 'live' AND revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_shares_artifact ON ai_prism.shares (artifact_kind, artifact_id) WHERE kind = 'artifact';

CREATE TABLE IF NOT EXISTS ai_prism.share_recipients (
  share_id BIGINT NOT NULL REFERENCES ai_prism.shares(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('user', 'group')),
  principal TEXT NOT NULL CHECK (principal <> '' AND principal = lower(principal) AND length(principal) <= 256),
  -- no 'owner': the source's owner is implicit and never a row
  role TEXT NOT NULL CHECK (role IN ('view', 'edit', 'manage')),
  added_by TEXT NOT NULL,
  added_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (share_id, kind, principal)
);
CREATE INDEX IF NOT EXISTS idx_share_recipients_principal ON ai_prism.share_recipients (kind, principal);

-- ---- functions -------------------------------------------------------------------

-- the admin switch for a mode ('snapshot' | 'live') and a kind ('chat' | 'artifact'), read from app_settings['sharing'] at every
-- statement. A missing row, a value of the wrong type or an unknown word reads as the DEFAULT of that key (snapshot, chats and
-- artifacts on; live OFF), exactly as server/sharingPolicy.ts normalizeSharing does, so a bad edit never turns sharing "all on".
CREATE OR REPLACE FUNCTION ai_prism.aip_sharing_on(m text, k text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = ai_prism, pg_temp
  AS $fn$
    WITH s AS (SELECT CASE WHEN jsonb_typeof(value) = 'object' THEN value ELSE '{}'::jsonb END AS v FROM ai_prism.app_settings WHERE key = 'sharing'
               UNION ALL SELECT '{}'::jsonb WHERE NOT EXISTS (SELECT 1 FROM ai_prism.app_settings WHERE key = 'sharing') LIMIT 1)
    SELECT coalesce(
             CASE m WHEN 'snapshot' THEN coalesce(CASE WHEN s.v ->> 'snapshot' IN ('on', 'off') THEN s.v ->> 'snapshot' END, 'on')
                    WHEN 'live' THEN coalesce(CASE WHEN s.v ->> 'live' IN ('on', 'off') THEN s.v ->> 'live' END, 'off') END = 'on', false)
       AND coalesce(
             CASE k WHEN 'chat' THEN coalesce(CASE WHEN s.v ->> 'chats' IN ('on', 'off') THEN s.v ->> 'chats' END, 'on')
                    WHEN 'artifact' THEN coalesce(CASE WHEN s.v ->> 'artifacts' IN ('on', 'off') THEN s.v ->> 'artifacts' END, 'on') END = 'on', false)
      FROM s
  $fn$;

-- valid = not revoked, not expired, and its mode and kind switched on
CREATE OR REPLACE FUNCTION ai_prism.aip_share_valid(s ai_prism.shares) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = ai_prism, pg_temp
  AS $fn$ SELECT s.revoked_at IS NULL AND s.expires_at > now() AND ai_prism.aip_sharing_on(s.mode, s.kind) $fn$;

-- valid shares the caller is a recipient of, directly or through a SCIM group ('{}' without identity or groups)
CREATE OR REPLACE FUNCTION ai_prism.aip_my_share_ids() RETURNS bigint[]
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = ai_prism, pg_temp
  AS $fn$
    SELECT coalesce(array_agg(DISTINCT s.id ORDER BY s.id), '{}'::bigint[])
      FROM ai_prism.shares s
      JOIN ai_prism.share_recipients r ON r.share_id = s.id,
           (SELECT lower(NULLIF(current_setting('app.user_email', true), '')) AS me, ai_prism.aip_my_groups() AS gs) i
     WHERE i.me IS NOT NULL
       AND ai_prism.aip_share_valid(s)
       AND ((r.kind = 'user' AND r.principal = i.me) OR (r.kind = 'group' AND r.principal = ANY (i.gs)))
  $fn$;

-- 1 view, 2 edit, 3 manage: the highest role of the caller on a VALID share; NULL for everybody else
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

-- chats of valid LIVE chat shares where the caller's rank is at least `min_rank`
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

-- artifacts of valid LIVE ARTIFACT shares of kind `akind` ('deck' | 'spreadsheet' | 'document' | 'image') at rank >= `min_rank`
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

-- INVOKER (row-level security applies): does artifact (akind, aid) belong to chat sid? Used by the share INSERT policy, so a share
-- cannot point at an artifact of another chat or one the sharer cannot read.
CREATE OR REPLACE FUNCTION ai_prism.aips_artifact_in_session(akind text, aid bigint, sid bigint) RETURNS boolean
  LANGUAGE sql STABLE
  SET search_path = ai_prism, pg_temp
  AS $fn$
    SELECT CASE akind
      WHEN 'deck' THEN EXISTS (SELECT 1 FROM ai_prism.chat_decks WHERE id = aid AND session_id = sid)
      WHEN 'spreadsheet' THEN EXISTS (SELECT 1 FROM ai_prism.chat_spreadsheets WHERE id = aid AND session_id = sid)
      WHEN 'document' THEN EXISTS (SELECT 1 FROM ai_prism.chat_documents WHERE id = aid AND session_id = sid)
      WHEN 'image' THEN EXISTS (SELECT 1 FROM ai_prism.chat_images WHERE id = aid AND session_id = sid)
      ELSE false END
  $fn$;

-- ---- triggers --------------------------------------------------------------------

-- D87, in the database: a snapshot recipient is always 'view'. A trigger, not a policy, so it binds the owner and the superuser too.
-- SECURITY DEFINER: it reads the share's mode whatever the caller may see.
CREATE OR REPLACE FUNCTION ai_prism.aips_recipient_role_guard() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = ai_prism, pg_temp
  AS $fn$
BEGIN
  IF NEW.role <> 'view' AND EXISTS (SELECT 1 FROM ai_prism.shares s WHERE s.id = NEW.share_id AND s.mode = 'snapshot') THEN
    RAISE EXCEPTION 'a snapshot share is view only: its recipients cannot have the role %', NEW.role USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$fn$;
DROP TRIGGER IF EXISTS aips_recipient_role_guard ON ai_prism.share_recipients;
CREATE TRIGGER aips_recipient_role_guard BEFORE INSERT OR UPDATE ON ai_prism.share_recipients
  FOR EACH ROW EXECUTE FUNCTION ai_prism.aips_recipient_role_guard();

-- a share changes only its expiry and its revocation (and revoking is one way): the mode, the token, the source, the title, the owner
-- and the snapshot are what the sharer acknowledged and never change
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
DROP TRIGGER IF EXISTS aips_share_guard ON ai_prism.shares;
CREATE TRIGGER aips_share_guard BEFORE UPDATE ON ai_prism.shares
  FOR EACH ROW EXECUTE FUNCTION ai_prism.aips_share_guard();

-- aipj_session_guard (0005), extended: besides "user_email never changes" and "moving a chat out of a project needs manage on it",
-- a chat that is NOT in a project cannot be moved into one by anybody but its creator. A live manager reads and rewrites a personal
-- chat (settings, history) but must not file it under a project. Everything 0005 allowed stays allowed.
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

-- an artifact keeps its chat and its creator whoever edits it (a live editor updates the content, never where it lives)
CREATE OR REPLACE FUNCTION ai_prism.aips_artifact_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = ai_prism, pg_temp
  AS $fn$
BEGIN
  IF NEW.session_id IS DISTINCT FROM OLD.session_id OR NEW.user_email IS DISTINCT FROM OLD.user_email THEN
    RAISE EXCEPTION 'an artifact''s chat and creator cannot change' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$fn$;

-- deleting an artifact deletes the shares that point at it, snapshot and live (the chat's own shares go by ON DELETE CASCADE)
CREATE OR REPLACE FUNCTION ai_prism.aips_artifact_share_cleanup() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = ai_prism, pg_temp
  AS $fn$
BEGIN
  DELETE FROM ai_prism.shares WHERE kind = 'artifact' AND artifact_kind = TG_ARGV[0] AND artifact_id = OLD.id;
  RETURN NULL;
END
$fn$;

DO $trg$
DECLARE
  t text;
  k text;
BEGIN
  FOREACH t IN ARRAY ARRAY['chat_decks', 'chat_spreadsheets', 'chat_documents', 'chat_images'] LOOP
    k := CASE t WHEN 'chat_decks' THEN 'deck' WHEN 'chat_spreadsheets' THEN 'spreadsheet' WHEN 'chat_documents' THEN 'document' ELSE 'image' END;
    EXECUTE format('DROP TRIGGER IF EXISTS aips_artifact_guard ON ai_prism.%I', t);
    EXECUTE format('CREATE TRIGGER aips_artifact_guard BEFORE UPDATE ON ai_prism.%I FOR EACH ROW EXECUTE FUNCTION ai_prism.aips_artifact_guard()', t);
    EXECUTE format('DROP TRIGGER IF EXISTS aips_artifact_share_cleanup ON ai_prism.%I', t);
    EXECUTE format('CREATE TRIGGER aips_artifact_share_cleanup AFTER DELETE ON ai_prism.%I FOR EACH ROW EXECUTE FUNCTION ai_prism.aips_artifact_share_cleanup(%L)', t, k);
  END LOOP;
END
$trg$;

-- ---- policies --------------------------------------------------------------------

DO $up$
DECLARE
  me constant text := 'NULLIF(current_setting(''app.user_email'', true), '''')';
  -- the shares the caller owns / is a valid recipient of
  mine constant text := 'ai_prism.shares s WHERE s.id = %I.share_id AND s.created_by = lower(' || 'NULLIF(current_setting(''app.user_email'', true), '''')' || ')';
  live1 constant text := '(SELECT ai_prism.aip_my_live_session_ids(1))::bigint[]';
  live2 constant text := '(SELECT ai_prism.aip_my_live_session_ids(2))::bigint[]';
  live3 constant text := '(SELECT ai_prism.aip_my_live_session_ids(3))::bigint[]';
  session_tables text[] := ARRAY['chat_messages', 'chat_compactions', 'chat_message_embeddings'];
  artifact_tables text[] := ARRAY['chat_decks', 'chat_spreadsheets', 'chat_documents'];
  t text;
  k text;
  p record;
BEGIN
  FOR p IN SELECT polname, polrelid::regclass::text AS t FROM pg_policy
            WHERE polname LIKE 'aips\_%'
              AND polrelid IN (SELECT c.oid FROM pg_class c WHERE c.relnamespace = 'ai_prism'::regnamespace) LOOP
    EXECUTE format('DROP POLICY %I ON %s', p.polname, p.t);
  END LOOP;

  -- shares: the owner and the valid recipients read; the owner creates (as herself, of a source she owns, or a project chat she
  -- manages in snapshot mode); the owner changes the expiry and revokes (the guard trigger limits the columns); the owner deletes
  -- (and the maintenance identity, 7 days after expiry or revocation: the retention sweep)
  EXECUTE 'CREATE POLICY aips_read ON ai_prism.shares FOR SELECT USING '
    '(created_by = lower(' || me || ') OR id = ANY ((SELECT ai_prism.aip_my_share_ids())::bigint[]))';
  EXECUTE 'CREATE POLICY aips_insert ON ai_prism.shares FOR INSERT WITH CHECK ('
    'created_by = lower(' || me || ') AND ai_prism.aip_sharing_on(mode, kind) '
    'AND (kind = ''chat'' OR ai_prism.aips_artifact_in_session(artifact_kind, artifact_id, session_id)) '
    'AND EXISTS (SELECT 1 FROM ai_prism.chat_sessions c WHERE c.id = shares.session_id AND ('
    '(c.project_id IS NULL AND lower(c.user_email) = lower(' || me || ')) '
    'OR (c.project_id IS NOT NULL AND shares.mode = ''snapshot'' AND ai_prism.aip_project_rank(c.project_id) >= 2))))';
  EXECUTE 'CREATE POLICY aips_update ON ai_prism.shares FOR UPDATE '
    'USING (created_by = lower(' || me || ')) WITH CHECK (created_by = lower(' || me || '))';
  EXECUTE 'CREATE POLICY aips_delete ON ai_prism.shares FOR DELETE USING (created_by = lower(' || me || '))';
  -- the maintenance identity (0007) reads and deletes only the shares that ended more than 7 days ago; nothing else of them changes
  EXECUTE 'CREATE POLICY aips_maint_read ON ai_prism.shares FOR SELECT USING (ai_prism.aip_maintenance() '
    'AND (expires_at < now() - interval ''7 days'' OR revoked_at < now() - interval ''7 days''))';
  EXECUTE 'CREATE POLICY aips_maint_delete ON ai_prism.shares FOR DELETE USING (ai_prism.aip_maintenance() '
    'AND (expires_at < now() - interval ''7 days'' OR revoked_at < now() - interval ''7 days''))';

  -- share_recipients: the roster is visible to the owner and to every valid recipient. The owner writes any row; on a LIVE share a
  -- manager (rank 3) writes rows too, and the role CHECK has no 'owner', so nobody is raised above manage. The role guard trigger
  -- refuses a snapshot recipient who is not 'view'. A recipient deletes her own row (leaves); the owner and a live manager delete any.
  EXECUTE format('CREATE POLICY aips_read ON ai_prism.share_recipients FOR SELECT USING '
    '(EXISTS (SELECT 1 FROM ' || mine || ') OR share_id = ANY ((SELECT ai_prism.aip_my_share_ids())::bigint[]))', 'share_recipients');
  EXECUTE format('CREATE POLICY aips_insert ON ai_prism.share_recipients FOR INSERT WITH CHECK '
    '(added_by = lower(' || me || ') AND (EXISTS (SELECT 1 FROM ' || mine || ') OR (ai_prism.aip_share_rank(share_id) = 3 '
    'AND EXISTS (SELECT 1 FROM ai_prism.shares s WHERE s.id = share_recipients.share_id AND s.mode = ''live''))))', 'share_recipients', 'share_recipients');
  EXECUTE format('CREATE POLICY aips_update ON ai_prism.share_recipients FOR UPDATE USING '
    '(EXISTS (SELECT 1 FROM ' || mine || ') OR (ai_prism.aip_share_rank(share_id) = 3 '
    'AND EXISTS (SELECT 1 FROM ai_prism.shares s WHERE s.id = share_recipients.share_id AND s.mode = ''live''))) WITH CHECK '
    '(EXISTS (SELECT 1 FROM ' || mine || ') OR (ai_prism.aip_share_rank(share_id) = 3 '
    'AND EXISTS (SELECT 1 FROM ai_prism.shares s WHERE s.id = share_recipients.share_id AND s.mode = ''live'')))',
    'share_recipients', 'share_recipients', 'share_recipients');
  EXECUTE format('CREATE POLICY aips_delete ON ai_prism.share_recipients FOR DELETE USING '
    '(EXISTS (SELECT 1 FROM ' || mine || ') OR ai_prism.aip_share_rank(share_id) = 3 '
    'OR (kind = ''user'' AND principal = lower(' || me || ')))', 'share_recipients');

  -- chat_sessions (live): read at rank 1, rewrite the settings at rank 3. The restrictive aipj_project_gate (0005) still applies.
  EXECUTE 'CREATE POLICY aips_live_read ON ai_prism.chat_sessions FOR SELECT USING (id = ANY (' || live1 || '))';
  EXECUTE 'CREATE POLICY aips_live_update ON ai_prism.chat_sessions FOR UPDATE USING (id = ANY (' || live3 || ')) WITH CHECK (id = ANY (' || live3 || '))';

  -- the session family: read at 1, post at 2, rewrite at 3
  FOREACH t IN ARRAY session_tables LOOP
    EXECUTE format('CREATE POLICY aips_live_read ON ai_prism.%I FOR SELECT USING (session_id = ANY (' || live1 || '))', t);
    EXECUTE format('CREATE POLICY aips_live_insert ON ai_prism.%I FOR INSERT WITH CHECK (session_id = ANY (' || live2 || '))', t);
    EXECUTE format('CREATE POLICY aips_live_update ON ai_prism.%I FOR UPDATE USING (session_id = ANY (' || live3 || ')) WITH CHECK (session_id = ANY (' || live3 || '))', t);
  END LOOP;
  -- tool calls hang off a message of such a session (the message policies above decide what the caller sees of the message)
  EXECUTE 'CREATE POLICY aips_live_read ON ai_prism.chat_tool_calls FOR SELECT USING (EXISTS (SELECT 1 FROM ai_prism.chat_messages m '
    'WHERE m.id = chat_tool_calls.message_id AND m.session_id = ANY (' || live1 || ')))';
  EXECUTE 'CREATE POLICY aips_live_insert ON ai_prism.chat_tool_calls FOR INSERT WITH CHECK (EXISTS (SELECT 1 FROM ai_prism.chat_messages m '
    'WHERE m.id = chat_tool_calls.message_id AND m.session_id = ANY (' || live2 || ')))';
  -- the Genie conversation is per user (0020): a recipient reads and writes only her own row, in a chat she may post to
  EXECUTE 'CREATE POLICY aips_live_read ON ai_prism.chat_genie_conversations FOR SELECT USING (user_email = lower(' || me || ') AND session_id = ANY (' || live2 || '))';
  EXECUTE 'CREATE POLICY aips_live_insert ON ai_prism.chat_genie_conversations FOR INSERT WITH CHECK (user_email = lower(' || me || ') AND session_id = ANY (' || live2 || '))';
  EXECUTE 'CREATE POLICY aips_live_update ON ai_prism.chat_genie_conversations FOR UPDATE USING (user_email = lower(' || me || ') AND session_id = ANY (' || live2 || ')) '
    'WITH CHECK (user_email = lower(' || me || ') AND session_id = ANY (' || live2 || '))';
  -- a poster's own ledger row, in a chat she may post to (the owner's token is never used for her)
  EXECUTE 'CREATE POLICY aips_live_insert ON ai_prism.usage_ledger FOR INSERT WITH CHECK (user_email = ' || me || ' AND session_id = ANY (' || live2 || '))';

  -- artifacts: a live CHAT share covers every artifact of the chat, a live ARTIFACT share covers that one artifact.
  -- read at 1, create at 2 (as herself), update at 2 (content only: the guard trigger pins the chat and the creator)
  FOREACH t IN ARRAY artifact_tables LOOP
    k := CASE t WHEN 'chat_decks' THEN 'deck' WHEN 'chat_spreadsheets' THEN 'spreadsheet' ELSE 'document' END;
    EXECUTE format('CREATE POLICY aips_live_read ON ai_prism.%I FOR SELECT USING (session_id = ANY (' || live1 || ') '
      'OR id = ANY ((SELECT ai_prism.aip_my_live_artifact_ids(%L, 1))::bigint[]))', t, k);
    EXECUTE format('CREATE POLICY aips_live_insert ON ai_prism.%I FOR INSERT WITH CHECK (user_email = ' || me || ' AND session_id = ANY (' || live2 || '))', t);
    EXECUTE format('CREATE POLICY aips_live_update ON ai_prism.%I FOR UPDATE USING (session_id = ANY (' || live2 || ') '
      'OR id = ANY ((SELECT ai_prism.aip_my_live_artifact_ids(%L, 2))::bigint[])) WITH CHECK (session_id = ANY (' || live2 || ') '
      'OR id = ANY ((SELECT ai_prism.aip_my_live_artifact_ids(%L, 2))::bigint[]))', t, k, k);
    -- the chat's owner may update every artifact in her chat, whoever created it (a live editor's included)
    EXECUTE format('CREATE POLICY aips_session_owner_update ON ai_prism.%I FOR UPDATE USING (EXISTS (SELECT 1 FROM ai_prism.chat_sessions c '
      'WHERE c.id = %I.session_id AND lower(c.user_email) = lower(' || me || '))) WITH CHECK (EXISTS (SELECT 1 FROM ai_prism.chat_sessions c '
      'WHERE c.id = %I.session_id AND lower(c.user_email) = lower(' || me || ')))', t, t, t);
  END LOOP;
  -- images: no edit route and no update policy
  EXECUTE 'CREATE POLICY aips_live_read ON ai_prism.chat_images FOR SELECT USING (session_id = ANY (' || live1 || ') '
    'OR id = ANY ((SELECT ai_prism.aip_my_live_artifact_ids(''image'', 1))::bigint[]))';
  EXECUTE 'CREATE POLICY aips_live_insert ON ai_prism.chat_images FOR INSERT WITH CHECK (user_email = ' || me || ' AND session_id = ANY (' || live2 || '))';

  -- the chat's owner reads every artifact of her chat, whoever created it (a live editor's or, in a project chat, a member's):
  -- she has to see a row to update or delete it, and the app lists them in her chat
  FOREACH t IN ARRAY ARRAY['chat_decks', 'chat_spreadsheets', 'chat_documents', 'chat_images'] LOOP
    EXECUTE format('CREATE POLICY aips_session_owner_read ON ai_prism.%I FOR SELECT USING (EXISTS (SELECT 1 FROM ai_prism.chat_sessions c '
      'WHERE c.id = %I.session_id AND lower(c.user_email) = lower(' || me || ')))', t, t);
    -- ... and deletes it (the permissive twin of the restrictive gate below: without it no policy lets her delete a row she did not create)
    EXECUTE format('CREATE POLICY aips_session_owner_delete ON ai_prism.%I FOR DELETE USING (EXISTS (SELECT 1 FROM ai_prism.chat_sessions c '
      'WHERE c.id = %I.session_id AND lower(c.user_email) = lower(' || me || ')))', t, t);
  END LOOP;

  -- the delete gate (RESTRICTIVE, so it ANDs with every permissive policy, aip_owner of 0003 and aipj_member_* of 0005 included):
  -- only the owner of the artifact's chat deletes it. Without it the row's creator, a live editor or a project member, could.
  FOREACH t IN ARRAY ARRAY['chat_decks', 'chat_spreadsheets', 'chat_documents', 'chat_images'] LOOP
    EXECUTE format('CREATE POLICY aips_owner_delete_gate ON ai_prism.%I AS RESTRICTIVE FOR DELETE USING (EXISTS (SELECT 1 FROM ai_prism.chat_sessions c '
      'WHERE c.id = %I.session_id AND lower(c.user_email) = lower(' || me || ')))', t, t);
  END LOOP;

  EXECUTE 'ALTER TABLE ai_prism.shares ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE ai_prism.shares NO FORCE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE ai_prism.share_recipients ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE ai_prism.share_recipients NO FORCE ROW LEVEL SECURITY';
END
$up$;

-- the audit trail of sharing (the aipa_ family of admin_audit, like 0020's project policy; NOT aips_, which the share tables own).
-- A signed-in user appends the share.* rows of her own action: only those actions, a strict target 'share:<id>' of a share she owns
-- or is a recipient of (a refusal that names no share uses 'share:none'), and details of at most 2 KB. Append-only: no update/delete.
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
