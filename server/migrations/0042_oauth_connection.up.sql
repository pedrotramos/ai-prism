-- 0042_oauth_connection (v2-scope runner-t7, D60): the health of the optional OAuth app connection. No grants table here (T8 adds it).
--
-- The admin's choice lives in app_settings['oauth_connection'] (migration 0007: read by all, written with the admin flag): no DDL.
--
-- oauth_connection_health   ONE row (id = 1): when the token endpoint last answered well, when it last failed, and the fixed code of that
--                           failure. Nothing else: no text, no user, no token. The app role may only READ it (one SELECT policy); it has
--                           no write policy at all, so a direct INSERT/UPDATE/DELETE changes 0 rows.
-- oauth_connection_report(ok, code)   SECURITY DEFINER, owned by the table owner: the ONLY way to move the row. A refresh by a non-admin
--                           user can report that the token endpoint answered or failed without any write right on app_settings. It sets
--                           the three fields and nothing else, and refuses any code outside the fixed set (network, timeout, http_5xx,
--                           invalid_client, redirect_mismatch, internal), so a provider message or a made-up status can never be stored.
--
-- The table is ENABLE without FORCE row-level security (like project_members and shares): the definer function writes it as the table
-- owner, and a FORCE policy would bind the owner too. Every other role, the app role included, is bound by the policy. The policy name
-- uses the aipoc_ prefix, which neither 0003's 'aip\_%' drop loop nor 0005/0008's 'aipj\_%' one touches.
-- DDL only; idempotent (IF NOT EXISTS, CREATE OR REPLACE, drop + create policy). Down: 0042_oauth_connection.down.sql.

CREATE TABLE IF NOT EXISTS ai_prism.oauth_connection_health (
  id SMALLINT PRIMARY KEY CHECK (id = 1),
  last_ok_at TIMESTAMPTZ,
  last_error_at TIMESTAMPTZ,
  last_error_code TEXT CHECK (last_error_code ~ '^[a-z_0-9]{1,48}$')
);
INSERT INTO ai_prism.oauth_connection_health (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

CREATE OR REPLACE FUNCTION ai_prism.oauth_connection_report(ok boolean, code text) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = ai_prism, pg_temp
  AS $fn$
  BEGIN
    IF ok IS NULL THEN
      RAISE EXCEPTION 'oauth_connection_report: ok is required' USING ERRCODE = '22023';
    END IF;
    IF ok THEN
      UPDATE ai_prism.oauth_connection_health SET last_ok_at = now() WHERE id = 1;
    ELSE
      -- the published fixed set (HEALTH_ERROR_CODES in shared/oauthConnection.ts): nothing else can be stored
      IF code IS NULL OR code NOT IN ('network', 'timeout', 'http_5xx', 'invalid_client', 'redirect_mismatch', 'internal') THEN
        RAISE EXCEPTION 'oauth_connection_report: invalid code' USING ERRCODE = '22023';
      END IF;
      UPDATE ai_prism.oauth_connection_health SET last_error_at = now(), last_error_code = code WHERE id = 1;
    END IF;
  END
  $fn$;
-- EXECUTE stays with PUBLIC (the default, like the definer functions of 0027): every app identity may report health, and the function
-- can do nothing else.

DO $up$
BEGIN
  EXECUTE 'DROP POLICY IF EXISTS aipoc_health_read ON ai_prism.oauth_connection_health';
  EXECUTE 'CREATE POLICY aipoc_health_read ON ai_prism.oauth_connection_health FOR SELECT USING (true)';
END
$up$;

ALTER TABLE ai_prism.oauth_connection_health ENABLE ROW LEVEL SECURITY;
