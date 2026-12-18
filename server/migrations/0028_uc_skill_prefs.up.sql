-- 0028_uc_skill_prefs (ui-polish-r3 SK2, "P10"): how each user wants each released Unity Catalog skill to behave, and the
-- per-chat override.
--
-- Why: the admin releases a UC skill (0025); the user decides whether it steers THEIR chats. Three modes: auto (the router may
-- apply it), manual (listed under "/" and applied only when picked), off (hidden). A newly released skill has no row and reads as
-- 'manual': nothing steers the model until the user chooses. The chat can override the user's default.
--
-- user_skill_prefs       one row per (user, release). Owner-only row-level security (ENABLE + FORCE, the 0003 `direct` shape:
--                        user_email = app.user_email in USING and WITH CHECK). A release that is deleted takes its prefs with it.
-- chat_sessions.skill_modes  jsonb { "<release id>": "auto" | "manual" | "off" }, the session wins over the user's default.
--                        Written only by the chat's owner (updateSession is owner-only); read with the session.
-- chat_messages.uc_skills    the UC skills a turn applied: [{ id, name, title, sha256 }], the PINNED version, so any answer is
--                        traceable to the exact instructions that steered it. NULL for every message without one.
--
-- Policy names use the aip_ prefix like 0003/0025. DDL only; idempotent. Down: 0028_uc_skill_prefs.down.sql.

CREATE TABLE IF NOT EXISTS ai_prism.user_skill_prefs (
  user_email TEXT NOT NULL,
  release_id BIGINT NOT NULL REFERENCES ai_prism.uc_skill_releases (id) ON DELETE CASCADE,
  mode TEXT NOT NULL CHECK (mode IN ('auto', 'manual', 'off')),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_email, release_id)
);

ALTER TABLE ai_prism.chat_sessions ADD COLUMN IF NOT EXISTS skill_modes JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE ai_prism.chat_messages ADD COLUMN IF NOT EXISTS uc_skills JSONB;

DO $up$
DECLARE
  me constant text := 'NULLIF(current_setting(''app.user_email'', true), '''')';
  p record;
BEGIN
  FOR p IN SELECT polname FROM pg_policy WHERE polrelid = 'ai_prism.user_skill_prefs'::regclass LOOP
    EXECUTE format('DROP POLICY %I ON ai_prism.user_skill_prefs', p.polname);
  END LOOP;
  EXECUTE format('CREATE POLICY aip_owner ON ai_prism.user_skill_prefs FOR ALL USING (user_email = %s) WITH CHECK (user_email = %s)', me, me);
END
$up$;

ALTER TABLE ai_prism.user_skill_prefs ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_prism.user_skill_prefs FORCE ROW LEVEL SECURITY;
