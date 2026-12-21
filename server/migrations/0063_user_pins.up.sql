-- 0063_user_pins (F1 pins): what each user pinned (chats, projects, agents, artifacts). A pin is a per-viewer preference, so it is a row per
-- (user, kind, ref), never a column on a shared entity. No foreign key: the reference is polymorphic (a chat or project id, an agent catalog key such as
-- 'studio:abc', an artifact as 'deck:45'); the app filters a pin whose target is gone or no longer visible when it reads.
-- Owner-only row-level security (ENABLE + FORCE, the 0034 shape: user_email = app.user_email in USING and WITH CHECK).
-- DDL only; idempotent. Down: 0063_user_pins.down.sql.

CREATE TABLE IF NOT EXISTS ai_prism.user_pins (
  user_email TEXT NOT NULL CHECK (user_email = lower(user_email) AND user_email <> ''),
  kind TEXT NOT NULL CHECK (kind IN ('chat', 'project', 'agent', 'artifact')),
  ref TEXT NOT NULL CHECK (length(ref) BETWEEN 1 AND 128),
  pinned_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_email, kind, ref)
);

DO $up$
DECLARE
  me constant text := 'NULLIF(current_setting(''app.user_email'', true), '''')';
BEGIN
  EXECUTE 'DROP POLICY IF EXISTS aip_owner ON ai_prism.user_pins';
  EXECUTE format('CREATE POLICY aip_owner ON ai_prism.user_pins FOR ALL USING (user_email = %s) WITH CHECK (user_email = %s)', me, me);
END
$up$;

ALTER TABLE ai_prism.user_pins ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_prism.user_pins FORCE ROW LEVEL SECURITY;
