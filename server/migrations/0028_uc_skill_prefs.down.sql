-- 0028_uc_skill_prefs (rollback): drops ai_prism.user_skill_prefs and the two columns it added.
-- DATA LOSS: every user's skill modes, every chat's skill override and the record of which UC skill steered each answer go with
-- them; the released skills (0025) stay. Idempotent.
DROP TABLE IF EXISTS ai_prism.user_skill_prefs;
ALTER TABLE ai_prism.chat_sessions DROP COLUMN IF EXISTS skill_modes;
ALTER TABLE ai_prism.chat_messages DROP COLUMN IF EXISTS uc_skills;
