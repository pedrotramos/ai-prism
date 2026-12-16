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
END
$up$;
