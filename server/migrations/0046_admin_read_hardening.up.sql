-- 0046_admin_read_hardening: the 0007 hardening of the admin reads (ADR-obs-2, H1).
--
-- Until now two policies let the ADMIN FLAG ALONE read a whole table through the app role:
--   aip_admin_read  (0007) on admin_audit   FOR SELECT USING (app.is_admin = 'on')
--   aipa_admin_read (0010) on usage_ledger  FOR SELECT USING (app.is_admin = 'on' AND an identity)
-- app.is_admin is a per-transaction setting the app writes itself, so a forged flag read every audit row and every user's ledger.
-- Both are dropped. The admin reads go only through four SECURITY DEFINER functions over a definer-only policy:
--   aipo_definer_read  FOR SELECT USING (current_user <> session_user AND app.is_admin = 'on')
-- Inside a definer function current_user is the table owner and session_user is the app role, so the policy admits the function and
-- nothing else (an app-role query has current_user = session_user). The aipo_ prefix stays clear of the 0003 'aip\_%', 0005 'aipj\_%',
-- 0026 'aipa_' and 0027 'aips_' drop loops. Net policy count: -2, +2.
--
-- Functions (STABLE, search_path = ai_prism, pg_temp, statement_timeout = 10s). Each body requires the flag, and every one but the boot
-- check also requires an identity; without them the result is empty, zero or false. None returns a content column (D6: metadata only).
--   aip_admin_list_audit(limit, before_id, action_prefix, actor_hash)  the audit page, newest first, 'ephemeral.started' excluded
--   aip_admin_audit_count(action)                                      { total, last24h, last7d } of one action (the ephemeral tile)
--   aip_admin_bootstrap_seen(targets, granted_at)                      the boot seed dedupe; runs with NO identity (db.ts boot path)
--   aip_admin_ledger_rollup(from, to, kind, user)                      the ledger by UTC day, user, kind and model (≤ 400 days)
--
-- The three readers are plpgsql with an insufficient_privilege handler: if the table owner is not the function owner (an
-- ownership transfer after the migration), the read finds no access and returns no rows / zero counts, never an error. The raw
-- policy is untouched. aip_admin_bootstrap_seen stays SQL and loud: a false there would write a duplicate boot audit row.
--
-- Idempotent: DROP POLICY IF EXISTS + CREATE, CREATE OR REPLACE, CREATE INDEX IF NOT EXISTS. No row is touched.
-- Down: 0046_admin_read_hardening.down.sql (roll the code back first: the previous release reads the raw tables).

DROP POLICY IF EXISTS aip_admin_read ON ai_prism.admin_audit;
DROP POLICY IF EXISTS aipo_definer_read ON ai_prism.admin_audit;
CREATE POLICY aipo_definer_read ON ai_prism.admin_audit FOR SELECT
  USING (current_user <> session_user AND coalesce(current_setting('app.is_admin', true), '') = 'on');

DROP POLICY IF EXISTS aipa_admin_read ON ai_prism.usage_ledger;
DROP POLICY IF EXISTS aipo_definer_read ON ai_prism.usage_ledger;
CREATE POLICY aipo_definer_read ON ai_prism.usage_ledger FOR SELECT
  USING (current_user <> session_user AND coalesce(current_setting('app.is_admin', true), '') = 'on');

-- period scans without a kind (the rollup); a plain CREATE INDEX, like 0010's
CREATE INDEX IF NOT EXISTS idx_usage_ledger_created_at ON ai_prism.usage_ledger (created_at);

CREATE OR REPLACE FUNCTION ai_prism.aip_admin_list_audit(p_limit int, p_before_id bigint, p_action_prefix text, p_actor_hash text)
  RETURNS TABLE (id bigint, at timestamptz, actor_hash text, action text, target text, details jsonb)
  LANGUAGE plpgsql STABLE SECURITY DEFINER
  SET search_path = ai_prism, pg_temp
  SET statement_timeout = '10s'
  AS $fn$
  #variable_conflict use_column
  BEGIN
    RETURN QUERY
    SELECT a.id, a.at, a.actor_hash, a.action, a.target, a.details
      FROM ai_prism.admin_audit a
     WHERE coalesce(current_setting('app.is_admin', true), '') = 'on'
       AND NULLIF(current_setting('app.user_email', true), '') IS NOT NULL
       AND (p_before_id IS NULL OR a.id < p_before_id)
       AND a.action <> 'ephemeral.started' -- counted, not listed (W3-6)
       AND (coalesce(p_action_prefix, '') = '' OR starts_with(a.action, p_action_prefix)) -- literal: '_' is no wildcard
       AND (coalesce(p_actor_hash, '') = '' OR a.actor_hash = p_actor_hash)
     ORDER BY a.id DESC
     LIMIT least(greatest(coalesce(p_limit, 50), 1), 201);
  EXCEPTION WHEN insufficient_privilege THEN
    RETURN; -- the function's owner cannot read the table (it was handed to another role): no access, no rows, no error
  END
  $fn$;

CREATE OR REPLACE FUNCTION ai_prism.aip_admin_audit_count(p_action text)
  RETURNS TABLE (total int, last24h int, last7d int)
  LANGUAGE plpgsql STABLE SECURITY DEFINER
  SET search_path = ai_prism, pg_temp
  SET statement_timeout = '10s'
  AS $fn$
  #variable_conflict use_column
  BEGIN
    RETURN QUERY
    SELECT count(*)::int,
           (count(*) FILTER (WHERE a.at >= now() - interval '24 hours'))::int,
           (count(*) FILTER (WHERE a.at >= now() - interval '7 days'))::int
      FROM ai_prism.admin_audit a
     WHERE coalesce(current_setting('app.is_admin', true), '') = 'on'
       AND NULLIF(current_setting('app.user_email', true), '') IS NOT NULL
       AND a.action = p_action;
  EXCEPTION WHEN insufficient_privilege THEN
    RETURN QUERY SELECT 0, 0, 0; -- no access: zero, not an error
  END
  $fn$;

-- the identity may be empty: the deploy's first-admin seed runs at boot with no user (server/audit.ts recordBootstrapAdminSeeds)
CREATE OR REPLACE FUNCTION ai_prism.aip_admin_bootstrap_seen(p_targets text[], p_granted_at text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = ai_prism, pg_temp
  SET statement_timeout = '10s'
  AS $fn$
    SELECT coalesce(current_setting('app.is_admin', true), '') = 'on'
       AND EXISTS (
         SELECT 1 FROM ai_prism.admin_audit a
          WHERE a.action = 'admins.add' AND a.actor_hash = 'auto-config' AND a.target = ANY (p_targets)
            AND (a.details->>'granted_at') IS NOT DISTINCT FROM p_granted_at)
  $fn$;

CREATE OR REPLACE FUNCTION ai_prism.aip_admin_ledger_rollup(p_from timestamptz, p_to timestamptz, p_kind text, p_user text)
  RETURNS TABLE (day date, user_email text, kind text, model text, calls int, unpriced int, cost_usd numeric,
                 prompt_tokens bigint, completion_tokens bigint, sessions int)
  LANGUAGE plpgsql STABLE SECURITY DEFINER
  SET search_path = ai_prism, pg_temp
  SET statement_timeout = '10s'
  AS $fn$
  #variable_conflict use_column
  BEGIN
    RETURN QUERY
    SELECT (l.created_at AT TIME ZONE 'UTC')::date, l.user_email, l.kind, l.model,
           count(*)::int,
           (count(*) FILTER (WHERE l.cost_usd IS NULL))::int,
           coalesce(sum(l.cost_usd), 0),
           coalesce(sum(l.prompt_tokens), 0)::bigint,
           coalesce(sum(l.completion_tokens), 0)::bigint,
           count(DISTINCT l.session_id)::int
      FROM ai_prism.usage_ledger l
     WHERE coalesce(current_setting('app.is_admin', true), '') = 'on'
       AND NULLIF(current_setting('app.user_email', true), '') IS NOT NULL
       AND p_from IS NOT NULL AND p_to IS NOT NULL AND p_to - p_from <= interval '400 days'
       AND l.created_at >= p_from AND l.created_at < p_to
       AND (p_kind IS NULL OR l.kind = p_kind)
       AND (p_user IS NULL OR l.user_email = p_user)
     GROUP BY 1, 2, 3, 4
     ORDER BY 1, 2, 3, 4;
  EXCEPTION WHEN insufficient_privilege THEN
    RETURN; -- the function's owner cannot read the table (it was handed to another role): no access, no rows, no error
  END
  $fn$;
