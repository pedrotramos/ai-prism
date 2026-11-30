-- 0025_uc_skills (rollback): drops ai_prism.uc_skill_releases.
-- DATA LOSS: every pinned release (and so every approved UC skill) goes with the table; the admin releases them again after an
-- up. The audit rows in admin_audit stay. Idempotent.
DROP TABLE IF EXISTS ai_prism.uc_skill_releases;
