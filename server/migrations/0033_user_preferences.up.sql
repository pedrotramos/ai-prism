-- 0033_user_preferences (v2-scope w1-confidence, AC4): the user's own display preferences that follow them across devices.
--
-- user_preferences  one row per user who ever changed one. show_confidence (default TRUE): whether the chat renders the confidence
--                   highlight (dotted underline on a provisional figure) and the confidence block. The model still produces the data;
--                   only rendering is gated. No row reads as the defaults, so the table is empty until a user flips something.
--                   Owner-only row-level security (ENABLE + FORCE, the 0003 `direct` shape: user_email = app.user_email in USING and
--                   WITH CHECK).
--
-- Policy name uses the aip_ prefix like 0003/0006. DDL only; idempotent. Down: 0033_user_preferences.down.sql.

CREATE TABLE IF NOT EXISTS ai_prism.user_preferences (
  user_email TEXT PRIMARY KEY,
  show_confidence BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

DO $up$
DECLARE
  me constant text := 'NULLIF(current_setting(''app.user_email'', true), '''')';
BEGIN
  EXECUTE 'DROP POLICY IF EXISTS aip_owner ON ai_prism.user_preferences';
  EXECUTE format('CREATE POLICY aip_owner ON ai_prism.user_preferences FOR ALL USING (user_email = %s) WITH CHECK (user_email = %s)', me, me);
END
$up$;

ALTER TABLE ai_prism.user_preferences ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_prism.user_preferences FORCE ROW LEVEL SECURITY;
