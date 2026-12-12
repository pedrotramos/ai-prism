-- 0034_user_tour (v2-scope w1-tour, AC2): where each user is in the first-visit product tour, so a second browser or device does not
-- replay it.
--
-- user_tour  one row per user who ever started, skipped or finished the tour. status is one of 'not_started' | 'skipped' | 'completed'
--            ('not_started' is what the "Redo tour" button in Settings writes; a user with NO row also reads as not_started, so the
--            table stays empty until a user acts). step is the last step shown (0-based), kept for the record. Owner-only row-level
--            security (ENABLE + FORCE, the 0003 `direct` shape: user_email = app.user_email in USING and WITH CHECK).
--            The last write to ARRIVE is the stored one (a plain upsert): no client clock decides the order, since two browsers' clocks
--            disagree. Each tab sends its own writes one at a time, in click order.
--
-- Policy name uses the aip_ prefix like 0003/0006/0028. DDL only; idempotent. Down: 0034_user_tour.down.sql.

CREATE TABLE IF NOT EXISTS ai_prism.user_tour (
  user_email TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'not_started' CHECK (status IN ('not_started', 'skipped', 'completed')),
  step INTEGER NOT NULL DEFAULT 0 CHECK (step >= 0 AND step <= 20),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

DO $up$
DECLARE
  me constant text := 'NULLIF(current_setting(''app.user_email'', true), '''')';
BEGIN
  EXECUTE 'DROP POLICY IF EXISTS aip_owner ON ai_prism.user_tour';
  EXECUTE format('CREATE POLICY aip_owner ON ai_prism.user_tour FOR ALL USING (user_email = %s) WITH CHECK (user_email = %s)', me, me);
END
$up$;

ALTER TABLE ai_prism.user_tour ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_prism.user_tour FORCE ROW LEVEL SECURITY;
