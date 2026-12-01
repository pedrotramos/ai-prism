-- 0025_uc_skills (ui-polish-r3 SK1): the admin's releases of Unity Catalog skills, pinned in Lakebase.
--
-- Why: a skill's body is an instruction to the model, so whoever can write it can steer every user's answers. Databricks keeps no
-- readable versions of a UC skill, so the APPROVED text is ours: an admin releases a skill, the app copies SKILL.md here with its
-- sha256, and the model is served from this copy, never from the live source. A re-sync that sees another sha256 flips the row to
-- 'changed' (the pin stays) until the admin reviews the diff and releases again.
--
-- uc_skill_releases  one row per (source, skill). `source_uri` is `uc-skills:<catalog>.<schema>` or `volume:/Volumes/...` (the
--                    fallback store); `name` is the namespaced `uc:<source>/<skill>`; `skill_md` is the whole pinned file and
--                    `body` the part after the frontmatter; `latest_sha256` is what the last re-sync saw at the source;
--                    `released_by_hash` is the keyed audit hash of the admin (never an e-mail: every user may read this table).
--                    status: released | changed (source differs from the pin) | unreleased (kept for the audit trail).
-- Row-level security (ENABLE + FORCE, the 0007 app_settings shape): everyone reads (the users' skill list is released AND
-- accessible, computed from this table); a write needs app.is_admin = 'on'. The per-user modes table and the per-session column
-- come with the user side (SK2), not here.
--
-- Policy names use the aip_ prefix like app_settings; 0003's 'aip\_%' drop loop only walks its own table list, so it never
-- touches this table. DDL only; idempotent. Down: 0025_uc_skills.down.sql.

CREATE TABLE IF NOT EXISTS ai_prism.uc_skill_releases (
  id BIGSERIAL PRIMARY KEY,
  source_uri TEXT NOT NULL,
  skill_name TEXT NOT NULL,
  name TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  skill_md TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  source_etag TEXT,
  latest_sha256 TEXT,
  disable_model_invocation BOOLEAN NOT NULL DEFAULT false,
  ignored_files JSONB NOT NULL DEFAULT '[]'::jsonb,
  size_chars INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'released' CHECK (status IN ('released', 'changed', 'unreleased')),
  released_by_hash TEXT,
  released_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (source_uri, skill_name),
  UNIQUE (name)
);

DO $up$
DECLARE
  is_admin constant text := '(coalesce(current_setting(''app.is_admin'', true), '''') = ''on'')';
  p record;
BEGIN
  FOR p IN SELECT polname FROM pg_policy WHERE polrelid = 'ai_prism.uc_skill_releases'::regclass LOOP
    EXECUTE format('DROP POLICY %I ON ai_prism.uc_skill_releases', p.polname);
  END LOOP;
  EXECUTE 'CREATE POLICY aip_read ON ai_prism.uc_skill_releases FOR SELECT USING (true)';
  EXECUTE format('CREATE POLICY aip_admin_insert ON ai_prism.uc_skill_releases FOR INSERT WITH CHECK %s', is_admin);
  EXECUTE format('CREATE POLICY aip_admin_update ON ai_prism.uc_skill_releases FOR UPDATE USING %s WITH CHECK %s', is_admin, is_admin);
  EXECUTE format('CREATE POLICY aip_admin_delete ON ai_prism.uc_skill_releases FOR DELETE USING %s', is_admin);
END
$up$;

ALTER TABLE ai_prism.uc_skill_releases ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_prism.uc_skill_releases FORCE ROW LEVEL SECURITY;
