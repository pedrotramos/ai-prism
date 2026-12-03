-- 0033_user_preferences (rollback): drops ai_prism.user_preferences with its policy.
-- DATA LOSS: every user's saved display preferences go with it (they fall back to the defaults: confidence shown). Idempotent.
DROP TABLE IF EXISTS ai_prism.user_preferences;
