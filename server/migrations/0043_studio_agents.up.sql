-- 0043_studio_agents (v2-scope agents-t1, design-agents §6.3): the Studio agents of the Agents tab. A Studio agent is private to its creator;
-- the creator may add editors (may change it) and run-only users (may only run its published version), by user or by SCIM group.
-- A share to every workspace/account user is a request that an admin approves (0044_agent_sharing); until then it changes nothing.
--
-- studio_agents          the live definition (draft_graph + revision for optimistic saves) and the number of the published version.
-- studio_agent_versions  immutable published versions: graph + graph_hash (sha256 of the canonical form, ADR-0017's canonicalisation).
-- studio_agent_members   who else may use the agent: kind user|group, role editor|user.
-- studio_agent_runs      one row per run, readable and writable by the RUNNER only (no admin read: runs and outputs are never curated).
--                        steps hold codes and timings, never payloads.
--
-- Access rank (decided in ONE place, aip_my_agent_ids, so a route and a policy can never disagree):
--   3 owner · 2 editor member · 1 run-only member (0044 adds the approved broad request) · 0 nobody. An empty identity is nobody.
-- aip_my_agent_ids(min_rank) / aip_my_agent_version_ids() are SECURITY DEFINER (they read the member rows the caller may not read), pinned to
-- search_path = ai_prism, pg_temp, and used ONLY in the InitPlan set form `col = ANY ((SELECT fn())::bigint[])`: evaluated once per statement,
-- never per row (ADR-0008's rule). studio_agents, studio_agent_versions and studio_agent_members are ENABLE without FORCE row-level security
-- because those functions read them as their owner (a FORCE policy would bind the owner and recurse); the app role is bound either way.
-- Editors may change every mutable column (draft, name, description, icon, published_version) and nothing else: id, owner_email and created_at
-- are immutable for everyone (trigger aip_studio_agents_guard). They cannot change members or delete (owner-only policies).
-- DDL only; idempotent (IF NOT EXISTS, CREATE OR REPLACE, drop + create policy). Down: 0043_studio_agents.down.sql.

-- steps are metadata only: every entry is an object with keys among node, status, ms, code, and scalar values of the right shape. A prompt, a
-- tool argument or a tool result can therefore never be stored in a step, whatever key it travels under.
CREATE OR REPLACE FUNCTION ai_prism.aip_run_steps_ok(steps jsonb) RETURNS boolean
  LANGUAGE sql IMMUTABLE
  SET search_path = ai_prism, pg_temp
  AS $fn$
    SELECT jsonb_typeof(steps) = 'array' AND jsonb_array_length(steps) <= 200 AND NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(steps) e
       WHERE jsonb_typeof(e) <> 'object'
          OR EXISTS (SELECT 1 FROM jsonb_object_keys(e) k WHERE k NOT IN ('node', 'status', 'ms', 'code'))
          OR (e ? 'node' AND (jsonb_typeof(e->'node') <> 'string' OR char_length(e->>'node') > 64))
          OR (e ? 'status' AND (jsonb_typeof(e->'status') <> 'string' OR (e->>'status') !~ '^[a-z_]{1,32}$'))
          OR (e ? 'ms' AND (jsonb_typeof(e->'ms') <> 'number' OR (e->>'ms')::numeric < 0 OR (e->>'ms')::numeric > 86400000))
          OR (e ? 'code' AND (jsonb_typeof(e->'code') <> 'string' OR (e->>'code') !~ '^[a-z_0-9.]{1,64}$'))
    )
  $fn$;

CREATE TABLE IF NOT EXISTS ai_prism.studio_agents (
  id BIGSERIAL PRIMARY KEY,
  owner_email TEXT NOT NULL CHECK (owner_email = lower(owner_email) AND char_length(owner_email) BETWEEN 1 AND 320),
  name TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  description TEXT NOT NULL DEFAULT '' CHECK (char_length(description) <= 500),
  icon TEXT CHECK (icon IS NULL OR char_length(icon) <= 64),
  draft_graph JSONB NOT NULL DEFAULT '{"nodes":[],"edges":[]}'::jsonb CHECK (jsonb_typeof(draft_graph) = 'object' AND pg_column_size(draft_graph) <= 4194304),
  revision INT NOT NULL DEFAULT 1 CHECK (revision >= 1),
  published_version INT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_studio_agents_owner ON ai_prism.studio_agents (owner_email, updated_at DESC);

CREATE TABLE IF NOT EXISTS ai_prism.studio_agent_versions (
  id BIGSERIAL PRIMARY KEY,
  agent_id BIGINT NOT NULL REFERENCES ai_prism.studio_agents(id) ON DELETE CASCADE,
  version INT NOT NULL CHECK (version >= 1),
  graph JSONB NOT NULL CHECK (jsonb_typeof(graph) = 'object' AND pg_column_size(graph) <= 4194304),
  graph_hash TEXT NOT NULL CHECK (char_length(graph_hash) BETWEEN 1 AND 128),
  created_by TEXT NOT NULL CHECK (created_by = lower(created_by)),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (agent_id, version)
);

-- the published version must be one of THIS agent's versions; deferred, so a version and the pointer to it commit together
DO $up$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'studio_agents_published_fk' AND conrelid = 'ai_prism.studio_agents'::regclass) THEN
    EXECUTE 'ALTER TABLE ai_prism.studio_agents ADD CONSTRAINT studio_agents_published_fk FOREIGN KEY (id, published_version) '
         || 'REFERENCES ai_prism.studio_agent_versions (agent_id, version) DEFERRABLE INITIALLY DEFERRED';
  END IF;
END
$up$;

CREATE TABLE IF NOT EXISTS ai_prism.studio_agent_members (
  agent_id BIGINT NOT NULL REFERENCES ai_prism.studio_agents(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('user', 'group')),
  principal TEXT NOT NULL CHECK (principal = lower(principal) AND char_length(principal) BETWEEN 1 AND 256),
  role TEXT NOT NULL CHECK (role IN ('editor', 'user')),
  added_by TEXT NOT NULL,
  added_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (agent_id, kind, principal)
);
CREATE INDEX IF NOT EXISTS idx_studio_agent_members_principal ON ai_prism.studio_agent_members (kind, principal);

CREATE TABLE IF NOT EXISTS ai_prism.studio_agent_runs (
  id BIGSERIAL PRIMARY KEY,
  agent_id BIGINT REFERENCES ai_prism.studio_agents(id) ON DELETE SET NULL,
  version INT,
  runner_email TEXT NOT NULL CHECK (runner_email = lower(runner_email) AND runner_email <> ''),
  trigger TEXT NOT NULL CHECK (trigger IN ('manual', 'chat', 'test')),
  session_id BIGINT REFERENCES ai_prism.chat_sessions(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'succeeded', 'failed', 'cancelled', 'awaiting_approval')),
  error_code TEXT CHECK (error_code IS NULL OR error_code ~ '^[a-z_0-9.]{1,64}$'),
  steps JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (ai_prism.aip_run_steps_ok(steps)),
  output JSONB CHECK (output IS NULL OR octet_length(output::text) <= 2000000),
  cost_usd NUMERIC(12, 6),
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_studio_agent_runs_runner ON ai_prism.studio_agent_runs (runner_email, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_studio_agent_runs_agent ON ai_prism.studio_agent_runs (agent_id) WHERE agent_id IS NOT NULL;

-- ---- triggers ------------------------------------------------------------------------------------------------------------------------
-- a published version never changes (any writer, the owner role and a superuser included)
CREATE OR REPLACE FUNCTION ai_prism.aip_agent_versions_immutable() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = ai_prism, pg_temp
  AS $fn$
  BEGIN
    RAISE EXCEPTION 'studio_agent_versions are immutable' USING ERRCODE = '42501';
  END
  $fn$;
DROP TRIGGER IF EXISTS aip_agent_versions_immutable ON ai_prism.studio_agent_versions;
CREATE TRIGGER aip_agent_versions_immutable BEFORE UPDATE ON ai_prism.studio_agent_versions
  FOR EACH ROW EXECUTE FUNCTION ai_prism.aip_agent_versions_immutable();

-- the identity of an agent never moves, whoever writes (editors change every other mutable column, by design)
CREATE OR REPLACE FUNCTION ai_prism.aip_studio_agents_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = ai_prism, pg_temp
  AS $fn$
  BEGIN
    IF NEW.id IS DISTINCT FROM OLD.id OR NEW.owner_email IS DISTINCT FROM OLD.owner_email OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'studio_agents: id, owner_email and created_at are immutable' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END
  $fn$;
DROP TRIGGER IF EXISTS aip_studio_agents_guard ON ai_prism.studio_agents;
CREATE TRIGGER aip_studio_agents_guard BEFORE UPDATE ON ai_prism.studio_agents
  FOR EACH ROW EXECUTE FUNCTION ai_prism.aip_studio_agents_guard();

-- ---- the rank functions (member-only form; 0044 replaces them to add the approved broad request) ---------------------------------------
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

-- ---- policies ------------------------------------------------------------------------------------------------------------------------
DO $up$
DECLARE
  me constant text := '(SELECT lower(NULLIF(current_setting(''app.user_email'', true), '''')))';
BEGIN
  -- studio_agents: the owner reads her own row directly (an INSERT ... RETURNING must see the row it just wrote); others by rank
  EXECUTE 'DROP POLICY IF EXISTS aipsa_agent_read ON ai_prism.studio_agents';
  EXECUTE format('CREATE POLICY aipsa_agent_read ON ai_prism.studio_agents FOR SELECT USING (owner_email = %s OR id = ANY ((SELECT ai_prism.aip_my_agent_ids(1))::bigint[]))', me);
  EXECUTE 'DROP POLICY IF EXISTS aipsa_agent_insert ON ai_prism.studio_agents';
  EXECUTE format('CREATE POLICY aipsa_agent_insert ON ai_prism.studio_agents FOR INSERT WITH CHECK (owner_email = %s)', me);
  EXECUTE 'DROP POLICY IF EXISTS aipsa_agent_update ON ai_prism.studio_agents';
  EXECUTE 'CREATE POLICY aipsa_agent_update ON ai_prism.studio_agents FOR UPDATE '
       || 'USING (id = ANY ((SELECT ai_prism.aip_my_agent_ids(2))::bigint[])) WITH CHECK (id = ANY ((SELECT ai_prism.aip_my_agent_ids(2))::bigint[]))';
  EXECUTE 'DROP POLICY IF EXISTS aipsa_agent_delete ON ai_prism.studio_agents';
  EXECUTE format('CREATE POLICY aipsa_agent_delete ON ai_prism.studio_agents FOR DELETE USING (owner_email = %s)', me);

  -- studio_agent_versions: read by rank (a run-only user: the published version); insert by an editor, as herself
  EXECUTE 'DROP POLICY IF EXISTS aipsa_version_read ON ai_prism.studio_agent_versions';
  EXECUTE 'CREATE POLICY aipsa_version_read ON ai_prism.studio_agent_versions FOR SELECT USING (id = ANY ((SELECT ai_prism.aip_my_agent_version_ids())::bigint[]))';
  EXECUTE 'DROP POLICY IF EXISTS aipsa_version_insert ON ai_prism.studio_agent_versions';
  EXECUTE format('CREATE POLICY aipsa_version_insert ON ai_prism.studio_agent_versions FOR INSERT WITH CHECK '
       || '(agent_id = ANY ((SELECT ai_prism.aip_my_agent_ids(2))::bigint[]) AND created_by = %s)', me);

  -- studio_agent_members: editors read the list, a member her own row; only the owner writes
  EXECUTE 'DROP POLICY IF EXISTS aipsa_member_read ON ai_prism.studio_agent_members';
  EXECUTE format('CREATE POLICY aipsa_member_read ON ai_prism.studio_agent_members FOR SELECT USING '
       || '(agent_id = ANY ((SELECT ai_prism.aip_my_agent_ids(2))::bigint[]) OR (kind = ''user'' AND principal = %s))', me);
  EXECUTE 'DROP POLICY IF EXISTS aipsa_member_insert ON ai_prism.studio_agent_members';
  EXECUTE 'CREATE POLICY aipsa_member_insert ON ai_prism.studio_agent_members FOR INSERT WITH CHECK (agent_id = ANY ((SELECT ai_prism.aip_my_agent_ids(3))::bigint[]))';
  EXECUTE 'DROP POLICY IF EXISTS aipsa_member_update ON ai_prism.studio_agent_members';
  EXECUTE 'CREATE POLICY aipsa_member_update ON ai_prism.studio_agent_members FOR UPDATE '
       || 'USING (agent_id = ANY ((SELECT ai_prism.aip_my_agent_ids(3))::bigint[])) WITH CHECK (agent_id = ANY ((SELECT ai_prism.aip_my_agent_ids(3))::bigint[]))';
  EXECUTE 'DROP POLICY IF EXISTS aipsa_member_delete ON ai_prism.studio_agent_members';
  EXECUTE 'CREATE POLICY aipsa_member_delete ON ai_prism.studio_agent_members FOR DELETE USING (agent_id = ANY ((SELECT ai_prism.aip_my_agent_ids(3))::bigint[]))';

  -- studio_agent_runs: the runner, and nobody else (no admin read)
  EXECUTE 'DROP POLICY IF EXISTS aipsa_run_runner ON ai_prism.studio_agent_runs';
  EXECUTE format('CREATE POLICY aipsa_run_runner ON ai_prism.studio_agent_runs FOR ALL USING (runner_email = %s) WITH CHECK (runner_email = %s)', me, me);
END
$up$;

ALTER TABLE ai_prism.studio_agents ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_prism.studio_agent_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_prism.studio_agent_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_prism.studio_agent_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_prism.studio_agent_runs FORCE ROW LEVEL SECURITY;
