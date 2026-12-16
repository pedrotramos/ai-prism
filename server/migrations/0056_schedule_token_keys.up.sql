-- 0056_schedule_token_keys (v2-scope sched-g-t1, design-schedules-jobs.md §15.15.4 "Key ring in UC"): the METADATA of the token key ring that encrypts
-- schedule_grants.enc_refresh. The ring itself (the 32-byte keys) lives in Unity Catalog secrets, owned by the app service principal, created and rotated by the
-- app; nothing of a key is ever stored here. One row per key id the rotation leader created:
--
--   key_id      k<N>: the suffix of the UC secret `schedules_token_key_k<N>` and the value of schedule_grants.key_id
--   created_at  when the leader created it (the primary is rotated when it is older than 90 days; kN is retired 97 days after k(N+1))
--   retired_at  when the leader deleted the UC secret (NULL = still in the ring)
--
-- Who may do what (FORCE ROW LEVEL SECURITY, policies prefixed aistk_; the scheduler identity is no user AND app.scheduler = 'on', set only by server/db/agentScheduler.ts):
--   the scheduler identity  all: the rotation leader records a created key and a retired key under its advisory lock (APR9)
--   an admin                read only (app.is_admin = 'on' AND a user): the admin card shows the ring's primary, its age and the next rotation date
--   everybody else          nothing (an owner, another user, no identity: 0 rows, no write)
--
-- Which grants carry a key (QA r2/1): a key must never be deleted while an active grant is still sealed with it, and a grant has an owner but not always a schedule, so the
-- rotation cannot find carriers through `schedules`. schedule_grants stays owner-only for every ordinary statement; ONE extra policy, aisg_definer_sched, admits a SELECT only
-- inside a SECURITY DEFINER function (current_user <> session_user, the aipo_definer_read pattern of 0046/0047) under the scheduler identity, and the only function that
-- uses it, aip_sched_key_carriers(key_id), returns owner e-mails and nothing else (no envelope, no key id, no scope). It RAISES for any other caller instead of returning an
-- empty set: an empty answer would read as "nobody carries it" and a key would be deleted. The rotation expires the carriers per owner as that owner (the mint pattern).
--
-- The fence (r4: the database, not a clock, decides whether a key may still seal). schedule_token_keys is the source of truth for key state: a key is LIVE while its row
-- exists with retired_at IS NULL.
--   aip_token_key_fence(key_id)  true when the key is live. It takes SELECT ... FOR SHARE on the key row, so the caller's transaction (the one that writes the grant) holds
--                                the row until it commits: the leader's UPDATE of retired_at waits for every seal in flight, and no seal that starts after it passes.
--   aip_token_keys_live()        the ids of the live keys: the provider's choice of the primary (the highest live key)
-- Both are SECURITY DEFINER and return no key material (a boolean, ids). A grant is written by its OWNER, so the fence has to work for every identity: two definer-only
-- policies (current_user <> session_user, the aipo_definer_read pattern) let ONLY these functions read the row and lock it (FOR SHARE needs the UPDATE policy too, with
-- WITH CHECK (false): a definer function can lock, never change). An ordinary statement of anyone still sees no row.
-- DDL only (after 0003 a migration never writes rows). Idempotent. Down: 0056_schedule_token_keys.down.sql.

CREATE TABLE IF NOT EXISTS ai_prism.schedule_token_keys (
  key_id TEXT PRIMARY KEY CHECK (key_id ~ '^k[0-9]{1,3}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  retired_at TIMESTAMPTZ,
  CONSTRAINT schedule_token_keys_retired_after_created CHECK (retired_at IS NULL OR retired_at >= created_at)
);

ALTER TABLE ai_prism.schedule_token_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_prism.schedule_token_keys FORCE ROW LEVEL SECURITY;

DO $up$
DECLARE
  admin constant text := '(coalesce(current_setting(''app.is_admin'', true), '''') = ''on'' AND (SELECT NULLIF(current_setting(''app.user_email'', true), '''')) IS NOT NULL)';
  sched constant text := '(coalesce(current_setting(''app.scheduler'', true), '''') = ''on'' AND (SELECT NULLIF(current_setting(''app.user_email'', true), '''')) IS NULL)';
BEGIN
  EXECUTE 'DROP POLICY IF EXISTS aistk_sched ON ai_prism.schedule_token_keys';
  EXECUTE format('CREATE POLICY aistk_sched ON ai_prism.schedule_token_keys FOR ALL USING (%s) WITH CHECK (%s)', sched, sched);
  EXECUTE 'DROP POLICY IF EXISTS aistk_admin_read ON ai_prism.schedule_token_keys';
  EXECUTE format('CREATE POLICY aistk_admin_read ON ai_prism.schedule_token_keys FOR SELECT USING (%s)', admin);

  EXECUTE 'DROP POLICY IF EXISTS aistk_definer_read ON ai_prism.schedule_token_keys';
  EXECUTE 'CREATE POLICY aistk_definer_read ON ai_prism.schedule_token_keys FOR SELECT USING (current_user <> session_user)';
  EXECUTE 'DROP POLICY IF EXISTS aistk_definer_lock ON ai_prism.schedule_token_keys';
  EXECUTE 'CREATE POLICY aistk_definer_lock ON ai_prism.schedule_token_keys FOR UPDATE USING (current_user <> session_user) WITH CHECK (false)';

  EXECUTE 'DROP POLICY IF EXISTS aisg_definer_sched ON ai_prism.schedule_grants';
  EXECUTE format('CREATE POLICY aisg_definer_sched ON ai_prism.schedule_grants FOR SELECT USING (current_user <> session_user AND %s AND owner_email <> '''')', sched);
END
$up$;

CREATE OR REPLACE FUNCTION ai_prism.aip_sched_key_carriers(p_key text) RETURNS TABLE (owner_email text)
  LANGUAGE plpgsql STABLE SECURITY DEFINER
  SET search_path = ai_prism, pg_temp
  AS $fn$
BEGIN
  IF NOT (coalesce(current_setting('app.scheduler', true), '') = 'on' AND NULLIF(current_setting('app.user_email', true), '') IS NULL) THEN
    RAISE EXCEPTION 'aip_sched_key_carriers: only the scheduler identity may ask' USING ERRCODE = '42501';
  END IF;
  IF p_key IS NULL OR p_key !~ '^k[0-9]{1,3}$' THEN
    RAISE EXCEPTION 'aip_sched_key_carriers: not a key id' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY SELECT g.owner_email FROM ai_prism.schedule_grants g WHERE g.key_id = p_key AND g.state = 'active' ORDER BY g.owner_email;
END
$fn$;

CREATE OR REPLACE FUNCTION ai_prism.aip_token_key_fence(p_key text) RETURNS boolean
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = ai_prism, pg_temp
  AS $fn$
BEGIN
  IF p_key IS NULL OR p_key !~ '^k[0-9]{1,3}$' THEN
    RAISE EXCEPTION 'aip_token_key_fence: not a key id' USING ERRCODE = '22023';
  END IF;
  PERFORM 1 FROM ai_prism.schedule_token_keys k WHERE k.key_id = p_key AND k.retired_at IS NULL FOR SHARE;
  RETURN FOUND;
END
$fn$;

CREATE OR REPLACE FUNCTION ai_prism.aip_token_keys_live() RETURNS TABLE (key_id text)
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = ai_prism, pg_temp
  AS $fn$
  SELECT k.key_id FROM ai_prism.schedule_token_keys k WHERE k.retired_at IS NULL ORDER BY k.key_id
$fn$;
